import { useState } from "react";
import { Navigate, Outlet, useLocation } from "react-router-dom";
import { useAuth } from "../auth/AuthProvider";
import { supabase } from "../lib/supabase";

export default function ProtectedRoute() {
  const { user, loading, accountStatus } = useAuth();
  const location = useLocation();
  const [signOutError, setSignOutError] = useState("");

  if (loading) {
    return (
      <div className="screen-center">
        <div className="spinner" />
        <p>Opening your library…</p>
      </div>
    );
  }
  if (!user) {
    return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  }

  if (accountStatus !== "active") {
    const deactivated = accountStatus === "deactivated";
    return (
      <div className="screen-center">
        <h2>{deactivated ? "Account deactivated" : "Account access unavailable"}</h2>
        <p>
          {deactivated
            ? "Your access to Elibrary has been suspended. Contact support if you believe this is an error."
            : "We could not verify your account status. Please sign out and try again."}
        </p>
        {signOutError && <div className="alert error">{signOutError}</div>}
        <button
          className="button button-secondary"
          onClick={async () => {
            const { error } = await supabase.auth.signOut();
            if (error) {
              setSignOutError(`Could not sign out: ${error.message}`);
              return;
            }
            window.location.assign("/#/login");
          }}
        >
          Sign out
        </button>
      </div>
    );
  }

  return <Outlet />;
}
