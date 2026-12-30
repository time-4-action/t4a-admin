/**
 * Under the email field of a user: what a new address does to the person.
 * `endsLogins`: with our own login service; Auth0 keeps them logged in.
 */
export function EmailChangeNote({ isSelf, endsLogins }: { isSelf: boolean; endsLogins: boolean }) {
  return (
    <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
      {isSelf
        ? "You can\u2019t change your own email. Another super admin has to do it."
        : endsLogins
          ? "A new email logs this person out of every app. At the next login they have to confirm it with a code we send to the new address."
          : "This person then logs in with the new email. Where they are logged in now, the old one counts until the next login."}
    </p>
  );
}
