import { Ban } from "lucide-react";

/** Marks someone who can't log in. */
export function BlockedBadge() {
  return (
    <span className="inline-flex items-center gap-1 shrink-0 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-destructive/10 text-destructive border border-destructive/25">
      <Ban className="w-3 h-3" />
      Blocked
    </span>
  );
}
