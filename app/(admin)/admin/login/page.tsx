import { redirect } from "next/navigation";
import type { Metadata } from "next";
import { currentAdmin } from "@/lib/adminAuth";
import { countAdmins } from "@/lib/adminUsers";
import { firebaseProblem } from "@/lib/firebaseAdmin";
import { site } from "@/lib/content";
import BootstrapAdminForm from "./BootstrapAdminForm";
import LoginForm from "./LoginForm";

export const metadata: Metadata = { title: "Sign in" };
export const dynamic = "force-dynamic";

function Card({
  title,
  sub,
  children,
}: {
  title: string;
  sub: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex min-h-screen items-center justify-center px-4 py-12">
      <div className="w-full max-w-sm">
        <div className="flex items-center gap-2.5">
          <span className="grid size-9 place-items-center rounded-lg bg-brand-600 font-display text-lg font-extrabold text-white">
            {site.name.charAt(0)}
          </span>
          <span>
            <span className="block font-display text-sm font-bold leading-tight">{site.name}</span>
            <span className="block text-[0.68rem] uppercase tracking-[0.14em] text-brand-700">
              Admin
            </span>
          </span>
        </div>

        <div className="card mt-5 p-6">
          <h1 className="font-display text-xl font-bold">{title}</h1>
          <p className="mt-1.5 text-sm text-muted">{sub}</p>
          {children}
        </div>
      </div>
    </div>
  );
}

export default async function AdminLoginPage() {
  if (await currentAdmin()) redirect("/admin");

  // Say what's wrong. This names variables and repeats Google's error text, but
  // never a credential value.
  const unavailable = (reason: string) => (
    <Card title="Sign-in is unavailable" sub="The admin panel can't reach its database.">
      <p className="mt-4 rounded-lg bg-red-50 p-3 text-sm leading-relaxed text-red-800">
        {reason}
      </p>
    </Card>
  );

  const problem = firebaseProblem();
  if (problem) {
    console.error(`[admin] Sign-in unavailable: ${problem}`);
    return unavailable(problem);
  }

  // Reading the account list is the first real call to Firestore, so it's where
  // a credential that loads but can't read shows up.
  let accounts: number;
  try {
    accounts = await countAdmins();
  } catch (err) {
    console.error("[admin] Sign-in unavailable: Firestore rejected the read:", err);
    const detail = err instanceof Error ? err.message : String(err);
    return unavailable(
      `Firestore rejected the request: ${detail.slice(0, 300)}. Check that FIREBASE_PROJECT_ID, ` +
        "FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY all come from the same service-account key.",
    );
  }

  // Open to anyone only while there are no accounts at all — see login/actions.ts.
  if (accounts === 0) {
    return (
      <Card
        title="Create the first admin"
        sub="Choose a username and password. You can add the rest of your team once you're in."
      >
        <BootstrapAdminForm />
      </Card>
    );
  }

  return (
    <Card title="Sign in" sub="Enter your admin username and password.">
      <LoginForm />
      <p className="mt-5 text-xs leading-relaxed text-faint">
        Lost your password? Contact your administrator.
      </p>
    </Card>
  );
}
