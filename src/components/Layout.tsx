
import { useCallback, useEffect, useRef, useState } from "react";
import { Capacitor } from "@capacitor/core";
import {
  ArrowUp,
  BookOpen,
  LayoutDashboard,
  RefreshCw,
  Search,
  UploadCloud,
  WalletCards,
} from "lucide-react";
import {
  Link,
  NavLink,
  Outlet,
  useLocation,
} from "react-router-dom";
import { useAuth } from "../auth/AuthProvider";
import FavourChat from "./FavourChat";
import {
  PageRefreshContext,
  type PageRefresh,
} from "./PageRefreshContext";
import { useNotifications } from "./NotificationProvider";
import { logSafeError } from "../lib/errors";

export default function Layout() {
  const { user, role } = useAuth();
  const { notifyError } = useNotifications();
  const location = useLocation();
  const isReader = location.pathname.startsWith("/read/");
  const isBookCollection = location.pathname === "/books";
  const isAndroidApp = Capacitor.getPlatform() === "android";
  const refreshHandlerRef = useRef<PageRefresh | null>(null);
  const refreshingRef = useRef(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [pullDistance, setPullDistance] = useState(0);
  const [refreshError, setRefreshError] = useState("");
  const [showBackToTop, setShowBackToTop] = useState(false);

  const registerRefresh = useCallback((refresh: PageRefresh) => {
    refreshHandlerRef.current = refresh;
    return () => {
      if (refreshHandlerRef.current === refresh) {
        refreshHandlerRef.current = null;
      }
    };
  }, []);

  const refreshCurrentPage = useCallback(async () => {
    const refresh = refreshHandlerRef.current;
    if (!refresh || refreshingRef.current) return;

    refreshingRef.current = true;
    setIsRefreshing(true);
    setRefreshError("");
    try {
      await refresh();
    } catch (error) {
      logSafeError("Could not refresh the current page:", error);
      setRefreshError("Couldn't refresh. Pull down to try again.");
      notifyError(error, "Couldn't refresh. Pull down to try again.");
    } finally {
      refreshingRef.current = false;
      setIsRefreshing(false);
      setPullDistance(0);
    }
  }, [notifyError]);

  useEffect(() => {
    if (!isAndroidApp || isReader) return;

    let startY: number | null = null;
    let startX: number | null = null;
    let distance = 0;

    function onTouchStart(event: TouchEvent) {
      const target = event.target instanceof Element ? event.target : null;
      if (
        refreshingRef.current ||
        !refreshHandlerRef.current ||
        event.touches.length !== 1 ||
        window.scrollY > 0 ||
        target?.closest(
          "input, textarea, select, button, [contenteditable='true'], [data-no-pull-refresh], .favour-root",
        )
      ) {
        startY = null;
        startX = null;
        distance = 0;
        return;
      }

      startY = event.touches[0].clientY;
      startX = event.touches[0].clientX;
      distance = 0;
      setRefreshError("");
    }

    function onTouchMove(event: TouchEvent) {
      if (startY === null || startX === null) return;
      if (event.touches.length !== 1) {
        startY = null;
        startX = null;
        distance = 0;
        setPullDistance(0);
        return;
      }

      const touch = event.touches[0];
      const deltaY = touch.clientY - startY;
      const deltaX = Math.abs(touch.clientX - startX);
      if (deltaY <= 0 || deltaX > deltaY) {
        startY = null;
        startX = null;
        distance = 0;
        setPullDistance(0);
        return;
      }

      distance = deltaY;
      setPullDistance(Math.min(deltaY, 92));
      if (deltaY > 10 && window.scrollY <= 0) {
        event.preventDefault();
      }
    }

    function onTouchEnd(event: TouchEvent) {
      if (event.touches.length > 0) return;
      if (startY !== null && distance >= 72) {
        void refreshCurrentPage();
      } else {
        setPullDistance(0);
      }
      startY = null;
      startX = null;
      distance = 0;
    }

    function onTouchCancel() {
      startY = null;
      startX = null;
      distance = 0;
      setPullDistance(0);
    }

    window.addEventListener("touchstart", onTouchStart, { passive: true });
    window.addEventListener("touchmove", onTouchMove, { passive: false });
    window.addEventListener("touchend", onTouchEnd, { passive: true });
    window.addEventListener("touchcancel", onTouchCancel, { passive: true });
    return () => {
      window.removeEventListener("touchstart", onTouchStart);
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("touchend", onTouchEnd);
      window.removeEventListener("touchcancel", onTouchCancel);
    };
  }, [isAndroidApp, isReader, refreshCurrentPage]);

  useEffect(() => {
    if (!isBookCollection) {
      setShowBackToTop(false);
      return;
    }

    const updateVisibility = () => setShowBackToTop(window.scrollY > 280);
    updateVisibility();
    window.addEventListener("scroll", updateVisibility, { passive: true });
    return () => window.removeEventListener("scroll", updateVisibility);
  }, [isBookCollection]);

  return (
    <div className={`app-shell ${isReader ? "reader-app-shell" : ""}`}>
      {!isReader && (
        <header className="topbar">
          <Link to="/" className="brand" aria-label="Elibrary home">
            <span className="brand-mark">
              <BookOpen size={19} />
            </span>
            <span>
              elibrary<span className="brand-period">.</span>
            </span>
          </Link>

          <nav className="main-nav" aria-label="Main navigation">
            <NavLink to="/books"><Search size={16} /> Explore</NavLink>
            <NavLink to="/upload"><UploadCloud size={16} /> Upload</NavLink>
            <NavLink to="/dashboard"><LayoutDashboard size={16} /> My library</NavLink>
            <NavLink to="/finance"><WalletCards size={16} /> Finance</NavLink>
            {role === "admin" && (
              <NavLink to="/admin"><LayoutDashboard size={16} /> Admin</NavLink>
            )}
          </nav>

          <div className="account-area">
            <Link
              to="/account"
              className="avatar account-avatar"
              title="Account settings"
              aria-label="Open account settings"
            >
              {(user?.email?.[0] ?? "R").toUpperCase()}
            </Link>
          </div>
        </header>
      )}

      {isAndroidApp && !isReader && (
        <div
          className={`pull-refresh-indicator ${
            pullDistance > 0 || isRefreshing || refreshError ? "visible" : ""
          } ${isRefreshing ? "refreshing" : ""}`}
          style={{
            transform: `translate(-50%, ${Math.max(0, pullDistance - 48)}px)`,
          }}
          role="status"
          aria-live="polite"
          aria-hidden={pullDistance <= 0 && !isRefreshing && !refreshError}
        >
          <RefreshCw size={17} />
          <span>
            {refreshError ||
              (isRefreshing
                ? "Refreshing…"
                : pullDistance >= 72
                  ? "Release to refresh"
                  : "Pull to refresh")}
          </span>
        </div>
      )}

      <PageRefreshContext.Provider value={registerRefresh}>
        <main className={isReader ? "reader-layout-content" : "page-wrap"}>
          <Outlet />
        </main>
      </PageRefreshContext.Provider>

      <FavourChat userId={user?.id ?? null} />

      {isBookCollection && showBackToTop && (
        <button
          type="button"
          className="back-to-top"
          aria-label="Back to top"
          title="Back to top"
          onClick={() =>
            window.scrollTo({
              top: 0,
              behavior: window.matchMedia("(prefers-reduced-motion: reduce)")
                .matches
                ? "auto"
                : "smooth",
            })
          }
        >
          <ArrowUp size={19} />
        </button>
      )}

      {!isReader && (
        <footer className="footer">
          <span>© {new Date().getFullYear()} Elibrary</span>
          <span>A little More Room to Read.</span>
        </footer>
      )}
    </div>
  );
}