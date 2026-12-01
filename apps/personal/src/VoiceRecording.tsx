import { useEffect, useRef, useState } from "react";
import { Mic, Square, X } from "lucide-react";
import { matrixVoiceMaxMs } from "./matrix-contract";

type Capture = { cancel(): void; stop?(): void };

export function VoiceRecording({ testId, disabled, onFile, onError, onActivity }: {
  testId: string; disabled?: boolean; onFile(file: File, duration: number): void; onError(message: string): void; onActivity?(active: boolean): void;
}) {
  const [state, setState] = useState<"idle" | "starting" | "recording">("idle");
  const capture = useRef<Capture | null>(null);

  useEffect(() => () => capture.current?.cancel(), []);
  useEffect(() => { onActivity?.(state !== "idle"); }, [onActivity, state]);

  async function record() {
    if (capture.current || disabled) return;
    let stream: MediaStream | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const release = () => { clearTimeout(timer); stream?.getTracks().forEach(track => track.stop()); };
    const current: Capture = {
      cancel() { capture.current = null; release(); },
    };
    capture.current = current;
    setState("starting");
    onError("");
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      if (capture.current !== current) { release(); return; }
      const formats = [
        { mime: "audio/ogg;codecs=opus", extension: "ogg" },
        { mime: "audio/webm;codecs=opus", extension: "webm" },
        { mime: "audio/mp4", extension: "m4a" },
      ];
      const format = formats.find(({ mime }) => MediaRecorder.isTypeSupported(mime));
      if (!format) throw new Error("此设备无法录制语音");
      const recorder = new MediaRecorder(stream, { mimeType: format.mime, audioBitsPerSecond: 64000 });
      const chunks: Blob[] = [];
      const started = performance.now();
      current.stop = () => { if (recorder.state === "recording") recorder.stop(); };
      recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      recorder.onstop = () => {
        release();
        if (capture.current !== current) return;
        capture.current = null;
        setState("idle");
        if (!chunks.length) { onError("录音为空，请重新录制。"); return; }
        onFile(new File(chunks, `语音.${format.extension}`, { type: recorder.mimeType }), Math.min(matrixVoiceMaxMs, Math.round(performance.now() - started)));
      };
      recorder.onerror = () => {
        if (capture.current !== current) return;
        current.cancel();
        setState("idle");
        onError("录音中断，请重试。");
      };
      recorder.start();
      timer = setTimeout(current.stop, matrixVoiceMaxMs);
      setState("recording");
    } catch (error) {
      if (capture.current !== current) return;
      current.cancel();
      setState("idle");
      onError(error instanceof DOMException && error.name === "NotAllowedError"
        ? "请允许 AgentRoom 访问麦克风后重试。" : "无法开始录音，请检查麦克风。");
    }
  }

  if (state === "idle") return <button type="button" className="im-icon" title="录制语音" aria-label="录制语音"
    data-testid={testId} disabled={disabled} onClick={() => void record()}><Mic size={18} aria-hidden="true" /></button>;
  return <div className="im-voice-recording">
    <button type="button" className="im-icon" title="停止录音" aria-label="停止录音" data-testid={`${testId}-stop`}
      disabled={state !== "recording"} onClick={() => capture.current?.stop?.()}><Square size={15} aria-hidden="true" /></button>
    <span role="status">{state === "recording" ? "录音中" : "正在启用麦克风…"}</span>
    <button type="button" className="im-icon" title="取消录音" aria-label="取消录音" data-testid={`${testId}-cancel`}
      onClick={() => { capture.current?.cancel(); setState("idle"); }}><X size={15} aria-hidden="true" /></button>
  </div>;
}
