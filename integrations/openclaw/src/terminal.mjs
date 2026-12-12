import { StringDecoder } from "node:string_decoder";

// Read directly in raw mode so the terminal never echoes the credential.
export function createTerminal(input = process.stdin, output = process.stdout) {
  if (!input.isTTY || !output.isTTY || typeof input.setRawMode !== "function") {
    throw new Error("Cairn setup needs a terminal with hidden input. Nothing saved.");
  }
  const print = (text) => output.write(text + "\n");
  const ask = (prompt, hidden = false) => new Promise((resolve, reject) => {
    const decoder = new StringDecoder("utf8");
    const characters = [];
    const wasRaw = Boolean(input.isRaw);
    const cleanup = () => {
      input.removeListener("data", data); input.removeListener("end", ended); input.removeListener("error", ended);
      input.setRawMode(wasRaw); input.pause(); output.write("\n");
    };
    const ended = () => { cleanup(); reject(new Error("cairn_input_unavailable")); };
    const data = (chunk) => {
      for (const c of decoder.write(chunk)) {
        if (c === "\x03" || c === "\x04" || c === "\x1b") { ended(); return; }
        if (c === "\r" || c === "\n") { cleanup(); resolve(characters.join("")); return; }
        if (c === "\x7f" || c === "\b") {
          if (characters.length) { characters.pop(); if (!hidden) output.write("\b \b"); }
        } else if (!/\p{Cc}/u.test(c)) {
          if (characters.length >= 16384) { ended(); return; }
          characters.push(c); if (!hidden) output.write(c);
        }
      }
    };
    try {
      input.setRawMode(true); output.write(prompt + (prompt.endsWith(" ") ? "" : " "));
      input.on("data", data); input.once("end", ended); input.once("error", ended); input.resume();
    } catch { ended(); }
  });
  return { ask, print };
}
