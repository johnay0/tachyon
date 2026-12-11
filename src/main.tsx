/* @refresh reload */
import { render } from "solid-js/web";
import "./styles/app.css";
import App from "./App";
import { init } from "./lib/engine";
import { native, isTauri } from "./lib/native";
import { settings } from "./lib/store";

// Read the persisted theme synchronously-ish before first paint to avoid a flash.
try {
  const cached = localStorage.getItem("tachyon:theme");
  if (cached) document.documentElement.dataset.theme = cached;
} catch {}

init()
  .catch((e) => console.error("init failed", e))
  .finally(() => {
    render(() => <App />, document.getElementById("root")!);
    try {
      localStorage.setItem("tachyon:theme", document.documentElement.dataset.theme ?? "dark");
    } catch {}
    if (isTauri) requestAnimationFrame(() => native.windowReady(!settings.startMinimized));
  });
