import type { CdpTransport } from "./cdp.js";
import type { BrowserInputRequest, BrowserKey } from "../sdk/protocol.js";

const keyCodes: Record<BrowserKey, number> = {
  Enter: 13, Backspace: 8, Tab: 9, Escape: 27, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39,
  SelectAll: 65,
};

async function press(page: CdpTransport, key: BrowserKey, signal: AbortSignal): Promise<void> {
  const params = {
    key: key === "SelectAll" ? "a" : key,
    code: key === "SelectAll" ? "KeyA" : key,
    windowsVirtualKeyCode: keyCodes[key],
    modifiers: key === "SelectAll" ? 2 : 0,
  };
  await page.send("Input.dispatchKeyEvent", { ...params, type: "rawKeyDown" }, signal);
  if (key === "Enter") {
    // Chrome submits native forms on the character event for Enter.
    await page.send("Input.dispatchKeyEvent", { ...params, type: "char", text: "\r", unmodifiedText: "\r" }, signal);
  }
  await page.send("Input.dispatchKeyEvent", { ...params, type: "keyUp" }, signal);
}

export async function dispatchBrowserInput(page: CdpTransport, input: BrowserInputRequest,
                                           signal: AbortSignal): Promise<void> {
  switch (input.type) {
    case "click": {
      const { x, y, button = "left", clickCount = 1 } = input;
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, signal);
      await page.send("Input.dispatchMouseEvent", {
        type: "mousePressed", x, y, button, buttons: button === "left" ? 1 : 2, clickCount,
      }, signal);
      await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, buttons: 0, clickCount }, signal);
      return;
    }
    case "wheel": {
      const { x, y, deltaX, deltaY } = input;
      await page.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY }, signal);
      return;
    }
    case "key":
      await press(page, input.key, signal);
      return;
    case "text":
      if (input.text) await page.send("Input.insertText", { text: input.text }, signal);
      if (input.submit) await press(page, "Enter", signal);
      return;
    case "refresh":
      await page.send("Page.reload", {}, signal);
      return;
    case "back": {
      const history = await page.send<{ currentIndex: number; entries: { id: number }[] }>(
        "Page.getNavigationHistory", {}, signal);
      const previous = history.entries[history.currentIndex - 1];
      if (previous) await page.send("Page.navigateToHistoryEntry", { entryId: previous.id }, signal);
    }
  }
}
