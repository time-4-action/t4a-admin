import { Ban } from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * What deleting someone does, and blocking as the first choice. Used by the user list's dialog and the user page.
 * `blocked` is undefined for someone the viewer may not block (only a super admin can, and nobody themselves).
 */
export function DeleteUserInfo({ name, blocked, onBlock }: { name: string; blocked?: boolean; onBlock: () => void }) {
  return (
    <div className="space-y-3 text-[12px] leading-relaxed text-foreground">
      {blocked ? (
        <p>This user is blocked and can&rsquo;t log in. You don&rsquo;t have to delete them.</p>
      ) : (
        <div className="rounded-xl border border-border bg-background p-3 space-y-2">
          <p>
            <span className="font-semibold">Is this person leaving? Block them instead.</span> They can&rsquo;t log in any
            more, nothing is lost, and you can undo it.
            {blocked === undefined && " A super admin can do that."}
          </p>
          {blocked === false && (
            <Button size="sm" className="h-8 text-xs w-full gap-1.5" onClick={onBlock}>
              <Ban className="w-3.5 h-3.5" />
              Block instead
            </Button>
          )}
        </div>
      )}
      <div className="space-y-1.5">
        <p>
          Deleting <span className="font-semibold text-destructive">{name}</span> cannot be undone:
        </p>
        <ul className="list-disc pl-4 space-y-1 text-muted-foreground">
          <li>Their login and all their access are gone, in every app.</li>
          <li>
            They lose their AI conversations, exports and connected shops. A new account with the same email does not get
            them back.
          </li>
          <li>Preorders, orders and invoices stay: they belong to the customer, not to the login.</li>
        </ul>
      </div>
    </div>
  );
}
