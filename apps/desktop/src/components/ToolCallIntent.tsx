export function ToolCallIntent({ intent }: { intent?: string }) {
  if (!intent) return null;
  return (
    <span className="min-w-0 truncate text-[var(--fg-2)]" title={intent}>
      {intent}
    </span>
  );
}
