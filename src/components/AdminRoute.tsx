import { Navigate, Outlet } from "react-router-dom";
import { useAuth } from "../auth/AuthProvider";
export default function AdminRoute() {
  const { role, loading } = useAuth();
  if (loading) return <div className="screen-center"><div className="spinner" /><p>Checking administrator access…</p></div>;
  if (role === null) {
    return (
      <div className="screen-center">
        <h2>Administrator access is temporarily unavailable</h2>
        <p>Please try again later.</p>
      </div>
    );
  }
  return role === "admin" ? <Outlet /> : <Navigate to="/books" replace />;
}
