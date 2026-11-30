import { contextBridge, ipcRenderer } from "electron";
import { MATRIX_IPC, type MatrixRuntimeCommand, type MatrixRuntimeResult } from "../shared/federated-matrix";

contextBridge.exposeInMainWorld("agentRoomMatrixRuntime", {
  listen: (callback: (id: string, command: MatrixRuntimeCommand) => void) => {
    ipcRenderer.on(MATRIX_IPC.command, (_event, id: string, command: MatrixRuntimeCommand) => callback(id, command));
  },
  onCancel: (callback: (id: string) => void) => ipcRenderer.on(MATRIX_IPC.cancel, (_event, id: string) => callback(id)),
  reply: (id: string, result: MatrixRuntimeResult | { error: string }) => ipcRenderer.send(MATRIX_IPC.result, id, result),
  changed: () => ipcRenderer.send(MATRIX_IPC.signal),
  authorityChanged: (kind: "rooms" | "owner") => ipcRenderer.send(MATRIX_IPC.authorityChanged, kind),
  deviceInboxChanged: () => ipcRenderer.send(MATRIX_IPC.deviceInboxChanged),
});
