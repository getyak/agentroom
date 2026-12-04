import type { DesktopUpdate, PersonalNotificationTarget } from "@agentstudio/personal/desktop-contract";
import { contextBridge, ipcRenderer } from "electron";
import type { FriendShareTarget } from "@agentstudio/personal/friend-share-links";
import { PERSONAL_IPC, type AgentStudioPersonal, type PersonalCommand } from "../shared/personal-api";
import { MATRIX_IPC } from "../shared/federated-matrix";

const info = ipcRenderer.sendSync(PERSONAL_IPC.info) as { platform: string; version: string; testMode: boolean } | null;
if (!info) throw new Error("Personal preload was loaded outside its trusted document");

let queuedFriendShare: FriendShareTarget | null = null;
let receiveFriendShare: ((target: FriendShareTarget) => void) | undefined;
ipcRenderer.on(PERSONAL_IPC.friendShare, (_event, target: FriendShareTarget) => {
  if (receiveFriendShare) receiveFriendShare(target);
  else queuedFriendShare = target;
});

let receiveNotification: ((target: PersonalNotificationTarget) => void) | undefined;
let lastNotificationToken: string | undefined;
const deliverNotification = () => {
  if (!receiveNotification) return;
  void (ipcRenderer.invoke(PERSONAL_IPC.notificationPeekClick) as Promise<{ token: string; target: PersonalNotificationTarget } | null>)
    .then(envelope => {
      if (!envelope || !receiveNotification || envelope.token === lastNotificationToken) return;
      receiveNotification(envelope.target);
      lastNotificationToken = envelope.token;
      ipcRenderer.send(PERSONAL_IPC.notificationAckClick, envelope.token);
    }).catch(() => {});
};
ipcRenderer.on(PERSONAL_IPC.notificationClicked, deliverNotification);

const api: AgentStudioPersonal = {
  platform: info.platform,
  version: info.version,
  testMode: info.testMode,
  update: command => ipcRenderer.invoke(PERSONAL_IPC.update, command),
  onUpdate: callback => {
    const listener = (_event: Electron.IpcRendererEvent, state: DesktopUpdate) => callback(state);
    ipcRenderer.on(PERSONAL_IPC.updateChanged, listener);
    return () => ipcRenderer.removeListener(PERSONAL_IPC.updateChanged, listener);
  },
  chooseProject: () => ipcRenderer.invoke(PERSONAL_IPC.chooseProject),
  chooseExecutionProject: () => ipcRenderer.invoke(PERSONAL_IPC.chooseExecutionProject),
  testWorkspace: (action) => ipcRenderer.invoke(PERSONAL_IPC.testWorkspace, action),
  request: (input) => ipcRenderer.invoke(PERSONAL_IPC.request, input),
  matrix: (command) => ipcRenderer.invoke(MATRIX_IPC.action, command),
  onMatrixChanged: (callback) => {
    const listener = () => callback();
    ipcRenderer.on(MATRIX_IPC.changed, listener);
    return () => ipcRenderer.removeListener(MATRIX_IPC.changed, listener);
  },
  saveArtifact: (id) => ipcRenderer.invoke(PERSONAL_IPC.saveArtifact, id),
  artifactAction: input => ipcRenderer.invoke(PERSONAL_IPC.artifactAction, input),
  copyDeviceInvitation: grantId => ipcRenderer.invoke(PERSONAL_IPC.copyDeviceInvitation, grantId),
  copyMatrixAccount: mxid => ipcRenderer.invoke(PERSONAL_IPC.copyMatrixAccount, mxid),
  copyPlayInvitation: input => ipcRenderer.invoke(PERSONAL_IPC.copyPlayInvitation, input),
  restart: () => ipcRenderer.invoke(PERSONAL_IPC.restart),
  nativeIntegration: (request) => ipcRenderer.invoke(PERSONAL_IPC.integration, request),
  onChanged: (callback) => {
    const listener = (_event: unknown, change?: { agentCardInbox?: boolean; friendsAccountChanged?: boolean; openAgentCardApprovals?: boolean }) => callback(change && {
      agentCardInbox: change.agentCardInbox === true, friendsAccountChanged: change.friendsAccountChanged === true, openAgentCardApprovals: change.openAgentCardApprovals === true,
    });
    ipcRenderer.on(PERSONAL_IPC.changed, listener);
    return () => ipcRenderer.removeListener(PERSONAL_IPC.changed, listener);
  },
  notifications: command => ipcRenderer.invoke(PERSONAL_IPC.notifications, command),
  onNotificationOpen: callback => {
    receiveNotification = callback;
    deliverNotification();
    return () => { if (receiveNotification === callback) receiveNotification = undefined; };
  },
  openFriendsSignIn: state => ipcRenderer.invoke(PERSONAL_IPC.friendsSignIn, state),
  cancelFriendsSignIn: state => ipcRenderer.invoke(PERSONAL_IPC.friendsSignInCancel, state),
  openReceivedAgentCard: input => ipcRenderer.invoke(PERSONAL_IPC.openReceivedAgentCard, input),
  onFriendShare: (callback) => {
    receiveFriendShare = callback;
    if (queuedFriendShare) {
      const target = queuedFriendShare;
      queuedFriendShare = null;
      callback(target);
    }
    return () => { if (receiveFriendShare === callback) receiveFriendShare = undefined; };
  },
  onCommand: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, command: PersonalCommand) => callback(command);
    ipcRenderer.on(PERSONAL_IPC.command, listener);
    return () => ipcRenderer.removeListener(PERSONAL_IPC.command, listener);
  },
};

contextBridge.exposeInMainWorld("agentStudioPersonal", api);
