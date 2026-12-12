// Offline example. A real adapter should authenticate the sender using the
// provider's event, keep provider credentials here and deduplicate outbound IDs.
import { createInterface } from "node:readline";
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\n");
for await (const line of createInterface({ input: process.stdin })) {
  const event = JSON.parse(line);
  if (event.type === "start" && event.protocol === 1) {
    emit({ type: "ready", protocol: 1 });
    if (process.env.MARISA_LOOPBACK_TEST === "1") {
      emit({ type: "message", id: "first", sender: "unauthorized", text: "ignored" });
    }
  } else if (event.type === "send") {
    const reply = { type: "message", id: event.id, sender: event.recipient, text: event.text };
    emit(reply);
    if (process.env.MARISA_LOOPBACK_TEST === "1") emit(reply);
  }
}
