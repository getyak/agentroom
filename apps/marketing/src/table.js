import {
  AmbientLight,
  CanvasTexture,
  CircleGeometry,
  Color,
  CylinderGeometry,
  DirectionalLight,
  Group,
  HemisphereLight,
  LinearFilter,
  MathUtils,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  OrthographicCamera,
  Scene,
  SRGBColorSpace,
  WebGLRenderer,
} from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";

const seats = [
  { position: [-2.35, -1.8], color: 0xdbeb42, rotation: -.77 },
  { position: [1.72, -2.3], color: 0xffa985, arms: true },
  { position: [-1.72, 2.25], color: 0xcab0f4, rotation: .55 },
  { position: [2.65, 1.07], color: 0x4046d7, arms: true },
];

function softShadow(width, opacity, texture) {
  const material = new MeshBasicMaterial({ map: texture, transparent: true, opacity, depthWrite: false });
  const shadow = new Mesh(new CircleGeometry(width, 40), material);
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = .004;
  return shadow;
}

function chair({ color, arms }) {
  const seat = new Group();
  const fabric = new MeshStandardMaterial({ color, roughness: .69 });
  const padding = new Mesh(new RoundedBoxGeometry(1.47, .59, 1.42, 6, .26), fabric);
  padding.position.y = .355;
  seat.add(padding);
  const back = new Mesh(new RoundedBoxGeometry(1.46, .83, .45, 6, .22), fabric);
  back.position.set(0, .91, .48);
  back.rotation.x = .22;
  seat.add(back);
  if (arms) {
    for (const side of [-1, 1]) {
      const arm = new Mesh(new RoundedBoxGeometry(.4, .63, 1.23, 6, .19), fabric);
      arm.position.set(side * .61, .64, .05);
      arm.rotation.z = side * -.1;
      seat.add(arm);
    }
  }
  return seat;
}

function shadowMap() {
  const canvas = document.createElement("canvas");
  canvas.width = 96;
  canvas.height = 96;
  const context = canvas.getContext("2d");
  const feather = context.createRadialGradient(48, 48, 10, 48, 48, 46);
  feather.addColorStop(0, "rgba(48,32,83,.92)");
  feather.addColorStop(.42, "rgba(52,37,87,.55)");
  feather.addColorStop(1, "rgba(48,32,83,0)");
  context.fillStyle = feather;
  context.fillRect(0, 0, 96, 96);
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.minFilter = LinearFilter;
  return texture;
}

export function mountTable(container, motionButton) {
  const renderer = new WebGLRenderer({ alpha: true, antialias: true, powerPreference: "low-power" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.65));
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.setClearColor(new Color(0x000000), 0);
  const scene = new Scene();
  const camera = new OrthographicCamera(-4.6, 4.6, 4, -4, .1, 50);
  camera.position.set(4.9, 7.6, 9.4);
  camera.lookAt(0, .25, .15);
  scene.add(new AmbientLight(0xf3e5ff, 1.05), new HemisphereLight(0xf5efff, 0xa08bd0, 1.55));
  const key = new DirectionalLight(0xffefd1, 2.05);
  key.position.set(-3, 7, 5);
  scene.add(key);
  const rim = new DirectionalLight(0xc4afff, .62);
  rim.position.set(6, 4, -4);
  scene.add(rim);

  const shadows = shadowMap();
  const layout = new Group();
  const pedestal = new Mesh(
    new CylinderGeometry(1.01, 1.11, .76, 72),
    new MeshStandardMaterial({ color: 0x242ab4, roughness: .57 }),
  );
  pedestal.position.y = .38;
  const tabletop = new Mesh(
    new CylinderGeometry(1.75, 1.72, .22, 96),
    new MeshStandardMaterial({ color: 0x3b44ec, roughness: .52 }),
  );
  tabletop.position.y = .83;
  layout.add(softShadow(2.42, .46, shadows), pedestal, tabletop);
  const furniture = seats.map((seat) => {
    const piece = chair(seat);
    piece.rotation.y = Math.atan2(seat.position[0], seat.position[1]);
    const shadow = softShadow(1.38, .46, shadows);
    shadow.scale.y = .78;
    layout.add(shadow, piece);
    return { piece, shadow, home: seat.position };
  });
  scene.add(layout);

  const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
  let paused = preference.matches;
  let inView = true;
  let frame = 0;
  let first = null;
  let baseAngle = 0;
  let pointerAngle = 0;
  let pitch = 0;
  let pointer = null;

  function draw(now) {
    frame = 0;
    first ??= now;
    const time = (now - first) / 1000;
    if (paused) {
      layout.rotation.set(0, baseAngle, 0);
    } else {
      layout.rotation.y = MathUtils.lerp(layout.rotation.y, baseAngle + pointerAngle + Math.sin(time * .65) * .035, .11);
      layout.rotation.x = MathUtils.lerp(layout.rotation.x, pitch, .08);
    }
    furniture.forEach(({ piece, shadow, home }, index) => {
      const entrance = paused ? 1 : MathUtils.smoothstep(time, index * .1, .64 + index * .1);
      const spread = 1 + (1 - entrance) * .15;
      piece.position.set(home[0] * spread, (1 - entrance) * .24, home[1] * spread);
      shadow.position.x = piece.position.x;
      shadow.position.z = piece.position.z;
    });
    renderer.render(scene, camera);
    if (!paused && inView && !document.hidden) schedule();
  }

  function schedule() {
    if (!frame) frame = requestAnimationFrame(draw);
  }

  function updateMotion(next) {
    paused = next;
    motionButton.setAttribute("aria-pressed", String(paused));
    motionButton.setAttribute("aria-label", paused ? "Play table animation" : "Pause table animation");
    motionButton.firstElementChild.textContent = paused ? "▶" : "Ⅱ";
    schedule();
  }

  function resize() {
    const { width, height } = container.getBoundingClientRect();
    if (!width || !height) return;
    const ratio = width / height;
    const view = ratio < 1.2 ? 3.85 : 3.72;
    camera.left = -view * ratio;
    camera.right = view * ratio;
    camera.top = view;
    camera.bottom = -view;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
    schedule();
  }

  new ResizeObserver(resize).observe(container);
  const observer = new IntersectionObserver(([entry]) => {
    inView = entry.isIntersecting;
    if (inView && !paused) schedule();
  });
  observer.observe(container);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && inView) schedule();
  });
  motionButton.addEventListener("click", () => updateMotion(!paused));
  preference.addEventListener("change", (event) => updateMotion(event.matches));

  container.addEventListener("pointerdown", (event) => {
    if (paused || event.button !== 0) return;
    pointer = event.clientX;
    container.setPointerCapture(event.pointerId);
  });
  container.addEventListener("pointermove", (event) => {
    if (paused) return;
    const bounds = container.getBoundingClientRect();
    if (pointer !== null) {
      baseAngle += (event.clientX - pointer) / bounds.width * 1.4;
      pointer = event.clientX;
    }
    if (event.pointerType !== "touch") {
      pointerAngle = ((event.clientX - bounds.left) / bounds.width - .5) * .18;
      pitch = ((event.clientY - bounds.top) / bounds.height - .5) * .12;
    }
  });
  for (const type of ["lostpointercapture", "pointerup", "pointercancel", "pointerleave"]) {
    container.addEventListener(type, () => {
      pointer = null;
      pointerAngle = 0;
      pitch = 0;
    });
  }
  renderer.domElement.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    delete container.dataset.renderer;
    inView = false;
  });
  renderer.domElement.addEventListener("webglcontextrestored", () => {
    container.dataset.renderer = "three";
    inView = true;
    schedule();
  });
  container.append(renderer.domElement);
  container.dataset.renderer = "three";
  resize();
  updateMotion(paused);
}
