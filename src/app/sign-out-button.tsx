"use client";

import { signOut } from "next-auth/react";

export function SignOutButton() {
  return (
    <button
      className="button button-quiet"
      onClick={() => signOut({ callbackUrl: "/login" })}
      type="button"
    >
      Odhlásit
    </button>
  );
}