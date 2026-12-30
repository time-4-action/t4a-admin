import { CircleAlert } from "lucide-react";

// Shown in place of usage, limits and conversations when the chat app's database cannot
// be read: zeros would look like real figures.
export function ChatUnavailableNotice() {
  return (
    <div role="status" className="flex items-start gap-3 rounded-xl border border-border bg-muted/30 px-4 py-3">
      <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
      <div>
        <p className="text-[13px] font-medium text-foreground">AI usage is not available right now</p>
        <p className="text-[12px] text-muted-foreground">Spend, limits and conversations come from the chat app, which did not answer. Try again in a few minutes.</p>
      </div>
    </div>
  );
}
