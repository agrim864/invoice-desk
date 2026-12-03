import { browserBackend } from "./browser-backend.mjs";

globalThis.invoiceDeskBrowser = browserBackend;
document.getElementById("workspace-label").textContent = "Stored in this browser";
document.getElementById("demo-link").hidden = false;
await import("./app.js");
