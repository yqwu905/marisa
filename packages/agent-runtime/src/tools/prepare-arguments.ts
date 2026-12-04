import { isRecord } from "../rpc-transport.js";

// Some gateways double-encode nested tool arguments. Decode only arrays and
// objects in their expected positions so ordinary schema errors stay visible.
function decode(value: unknown, accepts: (value: unknown) => boolean) {
  if (typeof value !== "string") return value;
  try {
    const parsed: unknown = JSON.parse(value);
    return accepts(parsed) ? parsed : value;
  } catch {
    return value;
  }
}

function items(value: unknown, transform: (item: unknown) => unknown) {
  const array = decode(value, Array.isArray);
  return Array.isArray(array) ? array.map(item => transform(decode(item, isRecord))) : array;
}

export function prepareItems(args: unknown, field: "questions" | "tasks") {
  if (!isRecord(args) || !(field in args)) return args;
  return { ...args, [field]: items(args[field], item => {
    if (field !== "questions" || !isRecord(item) || !("options" in item)) return item;
    return { ...item, options: items(item.options, option => option) };
  }) };
}
