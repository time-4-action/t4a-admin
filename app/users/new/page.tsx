import { loginServiceHost } from "@/lib/login-check";
import NewUserForm from "./new-user-form";

// Which login is used is a setting of the running app, not of the build.
export const dynamic = "force-dynamic";

export default function NewUserPage() {
  // Auth0 refuses a new user without a username; our own login service has none.
  return <NewUserForm needsUsername={!loginServiceHost()} />;
}
