import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { FriendsAccountProvider } from "./FriendsAccount";
import { WebWorkspace } from "./WebWorkspace";
import "./friends.css";
import "./web-workspace.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode><FriendsAccountProvider liveBrowser><WebWorkspace /></FriendsAccountProvider></StrictMode>,
);
