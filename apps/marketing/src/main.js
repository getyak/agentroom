import "./style.css";
import "./start.css";
import "./install.css";

const people = {
  ava: { name: "Ava", mark: "A", color: "peach", role: "Friend" },
  max: { name: "Max", mark: "M", color: "blue", role: "Friend" },
  kit: { name: "阿屋 Roo", mark: "✦", color: "lime", role: "AI · guide" },
  scout: { name: "Scout", mark: "✳", color: "", role: "AI · researcher" },
  draft: { name: "Draft", mark: "✳", color: "", role: "AI · writer" },
  you: { name: "You", mark: "Y", color: "blue", role: "You" },
};

const rooms = {
  weekend: {
    title: "Weekend plans",
    members: ["ava", "max", "kit", "scout"],
    messages: [
      ["ava", "Somewhere by the water this Saturday?"],
      ["max", "I’m in. Somewhere we can get to without a car."],
      ["scout", "I found two options near the train: a coast walk and a picnic by the river."],
      ["kit", "Let’s vote, then I’ll put the plan in a note here."],
    ],
    question: "What should we do on Saturday?",
    choices: ["Coast walk", "Picnic"],
    notes: [
      "Saturday, 10:00. Meet by the station, bring water and pack a layer for the coast.",
      "Saturday, 12:00. Meet at the riverside picnic tables. Bring something to share.",
    ],
    followup: ["kit", "That’s in the example chat. Try the poll to see how the plan gets saved."],
  },
  opinion: {
    title: "A second opinion",
    members: ["ava", "kit", "scout"],
    messages: [
      ["ava", "Do we ship the little photo club page this week?"],
      ["kit", "Start with a date, a meetup spot and a clear way to RSVP."],
      ["scout", "I’d also test the RSVP link on someone’s phone before sharing it."],
    ],
    question: "What should we tackle first?",
    choices: ["Test the RSVP", "Write the intro"],
    notes: ["Ask a friend to try the RSVP from their phone.", "Draft a two-line intro and ask the group to read it."],
    followup: ["scout", "Good to have another point of view. Pick a next step below."],
  },
  make: {
    title: "Make a small thing",
    members: ["ava", "max", "kit", "draft"],
    messages: [
      ["ava", "What if we make a tiny neighborhood field guide?"],
      ["max", "I can take pictures of the weirdest front doors."],
      ["draft", "I can start the first page with a short title and three places."],
      ["kit", "Pick a format and I’ll keep a brief here for everyone."],
    ],
    question: "What should we make?",
    choices: ["A one-page guide", "A walking map"],
    notes: ["A one-page guide with three doors, one caption per photo and a printable layout.", "A walking map with three stops and a short note at each one."],
    followup: ["draft", "Saved to this example conversation. The poll can turn the idea into a shared brief."],
  },
};

const timeline = document.querySelector("[data-timeline]");
const memberList = document.querySelector("[data-members]");
const roomLabels = document.querySelectorAll("[data-room-name]");
const detail = document.querySelector("[data-room-detail]");
const composer = document.querySelector("[data-composer]");
const messageField = composer.querySelector("input");
const chatStatus = document.querySelector("[data-chat-status]");
const scenarioButtons = document.querySelectorAll("[data-scenario]");
const inviteDialog = document.querySelector("[data-invite-dialog]");
const copyStatus = document.querySelector("[data-copy-status]");
const invitation = document.querySelector("#invite-link");
const demoURL = new URL(location.href);
const requested = demoURL.searchParams.get("demo");
let current = Object.hasOwn(rooms, requested) ? requested : "weekend";
const invitedRoom = demoURL.searchParams.get("invited") === "1" ? current : null;
const state = new Map(Object.keys(rooms).map((key) => [key, { messages: [], vote: null }]));

function el(tag, { text, className, ...attributes } = {}) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}

function avatar({ mark, color }) {
  return el("span", { className: `avatar ${color}`, text: mark, "aria-hidden": "true" });
}

function bubble([key, text]) {
  const person = people[key];
  const isAI = person.role.startsWith("AI");
  const row = el("article", { className: `message ${isAI ? "ai" : key === "you" ? "you" : "friend"}` });
  const content = el("div");
  const heading = el("div", { className: "message-head" });
  heading.append(el("b", { text: person.name }));
  if (isAI) heading.append(el("small", { text: "AI" }));
  content.append(heading, el("div", { className: "message-bubble", text }));
  row.append(avatar(person), content);
  return row;
}

function poll(room, session) {
  const form = el("form");
  const field = el("fieldset", { className: "poll", "data-testid": "marketing-poll" });
  field.append(el("legend", { text: room.question }));
  room.choices.forEach((choice, index) => {
    const label = el("label", { className: "poll-option" });
    const input = el("input", { type: "radio", name: "choice", value: index, required: "", "data-testid": `marketing-poll-option-${index}` });
    input.checked = session.vote === index;
    input.disabled = session.vote !== null;
    label.append(input, document.createTextNode(choice));
    field.append(label);
  });
  if (session.vote === null) {
    field.append(el("button", { type: "submit", className: "vote", text: "Vote", "data-testid": "marketing-vote" }));
  } else {
    field.append(el("p", { className: "poll-result", text: `Vote saved for ${room.choices[session.vote]}.` }));
  }
  form.append(field);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const choice = new FormData(form).get("choice");
    if (choice === null || session.vote !== null) return;
    session.vote = Number(choice);
    chatStatus.textContent = `Vote saved. Shared note ready for ${room.choices[session.vote]}.`;
    render();
    timeline.querySelector("summary")?.focus({ preventScroll: true });
    timeline.scrollTop = timeline.scrollHeight;
  });
  return form;
}

function note(room, vote) {
  const disclosure = el("details", { className: "group-note", "data-testid": "marketing-note" });
  disclosure.append(el("summary", { text: "Shared note" }), el("p", { text: room.notes[vote] }));
  return disclosure;
}

function render() {
  const room = rooms[current];
  const session = state.get(current);
  for (const label of roomLabels) label.textContent = room.title;
  for (const button of scenarioButtons) button.setAttribute("aria-pressed", String(button.dataset.scenario === current));
  const humans = room.members.filter((key) => people[key].role === "Friend").length;
  detail.textContent = `${humans} ${humans === 1 ? "friend" : "friends"} · ${room.members.length - humans} AI`;
  if (current === invitedRoom) detail.textContent += " · Preview invite opened";
  memberList.replaceChildren(...room.members.map((key) => {
    const person = people[key];
    const row = el("div", { className: "member" });
    const label = el("div");
    label.append(el("b", { text: person.name }), el("small", { text: person.role }));
    row.append(avatar(person), label);
    return row;
  }));
  timeline.replaceChildren(...room.messages.map(bubble), poll(room, session));
  if (session.vote !== null) timeline.append(note(room, session.vote));
  timeline.append(...session.messages.map(bubble));
  messageField.placeholder = `Message ${room.title}…`;
}

for (const button of scenarioButtons) {
  button.addEventListener("click", () => {
    if (current === button.dataset.scenario) return;
    current = button.dataset.scenario;
    render();
    timeline.scrollTop = 0;
    chatStatus.textContent = `Opened ${rooms[current].title}.`;
  });
}

composer.addEventListener("submit", (event) => {
  event.preventDefault();
  const message = messageField.value.trim();
  if (!message) return;
  const session = state.get(current);
  session.messages.push(["you", message]);
  if (session.messages.length === 1) session.messages.push(rooms[current].followup);
  messageField.value = "";
  render();
  timeline.scrollTop = timeline.scrollHeight;
  chatStatus.textContent = "Demo message sent.";
});

document.querySelector("[data-invite]").addEventListener("click", () => {
  const url = new URL(location.href);
  url.search = "";
  url.searchParams.set("demo", current);
  url.searchParams.set("invited", "1");
  url.hash = "demo";
  invitation.value = url.href;
  copyStatus.textContent = "";
  inviteDialog.showModal();
});

document.querySelector("[data-copy-invite]").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(invitation.value);
    copyStatus.textContent = "Link copied.";
  } catch {
    invitation.select();
    copyStatus.textContent = "Select Copy to share this link.";
  }
});

const filmDialog = document.querySelector("[data-film-dialog]");
const film = document.querySelector("[data-film-video]");
for (const trigger of document.querySelectorAll("[data-film]")) {
  trigger.addEventListener("click", (event) => {
    if (typeof filmDialog.showModal !== "function") return;
    event.preventDefault();
    filmDialog.showModal();
    film.play().catch(() => {});
  });
}
filmDialog.addEventListener("close", () => film.pause());

const installDialog = document.querySelector("[data-install-dialog]");
const installStage = installDialog.querySelector("[data-install-stage]");
const installSteps = installDialog.querySelectorAll("[data-install-step]");
const installPanels = installDialog.querySelectorAll("[data-install-panel]");

function showInstallStep(step) {
  installStage.dataset.step = step;
  for (const button of installSteps) {
    button.setAttribute("aria-expanded", String(button.dataset.installStep === step));
  }
  for (const panel of installPanels) {
    panel.hidden = panel.dataset.installPanel !== step;
  }
}

for (const trigger of document.querySelectorAll("[data-install]")) {
  trigger.addEventListener("click", (event) => {
    if (typeof installDialog.showModal !== "function" || event.defaultPrevented ||
        event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    showInstallStep("zip");
    installDialog.showModal();
  });
}
for (const button of installSteps) {
  button.addEventListener("click", () => showInstallStep(button.dataset.installStep));
}

render();
const art = document.querySelector("[data-table]");
if ("IntersectionObserver" in window) {
  const observer = new IntersectionObserver((entries) => {
    if (entries.some((entry) => entry.isIntersecting)) {
      observer.disconnect();
      import("./table.js").then(({ mountTable }) => mountTable(art, document.querySelector("[data-motion]"))).catch(() => {});
    }
  }, { rootMargin: "100px" });
  observer.observe(art);
}
