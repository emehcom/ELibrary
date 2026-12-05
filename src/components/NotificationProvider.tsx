import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  AlertCircle,
  CheckCircle2,
  Info,
  TriangleAlert,
  X,
} from "lucide-react";
import { safeErrorMessage } from "../lib/errors";

export type NotificationType = "success" | "error" | "warning" | "info";

type Notification = {
  id: number;
  message: string;
  type: NotificationType;
};

type NotificationContextValue = {
  notify: (message: string, type?: NotificationType) => void;
  notifyError: (error: unknown, fallback?: string) => void;
};

const NotificationContext = createContext<NotificationContextValue | null>(
  null,
);

const notificationIcons = {
  success: CheckCircle2,
  error: AlertCircle,
  warning: TriangleAlert,
  info: Info,
};

export function NotificationProvider({ children }: { children: ReactNode }) {
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const nextId = useRef(0);
  const timers = useRef(new Map<number, number>());
  const handledErrors = useRef(new WeakSet<object>());
  const lastGlobalErrorAt = useRef(0);
  const offlineRef = useRef(!navigator.onLine);
  const initialOfflineNotified = useRef(false);

  const dismiss = useCallback((id: number) => {
    const timer = timers.current.get(id);
    if (timer !== undefined) window.clearTimeout(timer);
    timers.current.delete(id);
    setNotifications((current) => current.filter((item) => item.id !== id));
  }, []);

  const notify = useCallback((message: string, type: NotificationType = "info") => {
    const id = ++nextId.current;
    setNotifications((current) => [...current, { id, message, type }]);
    timers.current.set(
      id,
      window.setTimeout(() => {
        timers.current.delete(id);
        setNotifications((current) => current.filter((item) => item.id !== id));
      }, 5000),
    );
  }, []);

  const notifyError = useCallback(
    (
      error: unknown,
      fallback = "Something went wrong. Please try again.",
    ) => {
      notify(safeErrorMessage(error, fallback), "error");
    },
    [notify],
  );

  useEffect(() => {
    if (offlineRef.current && !initialOfflineNotified.current) {
      initialOfflineNotified.current = true;
      notify(
        "You're offline. Some Elibrary features may be temporarily unavailable.",
        "warning",
      );
    }

    const onOffline = () => {
      if (offlineRef.current) return;
      offlineRef.current = true;
      notify(
        "You're offline. Some Elibrary features may be temporarily unavailable.",
        "warning",
      );
    };
    const onOnline = () => {
      if (!offlineRef.current) return;
      offlineRef.current = false;
      notify("Connection restored. You can continue using Elibrary.", "success");
    };
    const onError = (event: ErrorEvent) => {
      const error = event.error;
      if (error && typeof error === "object") {
        if (handledErrors.current.has(error)) return;
        handledErrors.current.add(error);
      }
      if (Date.now() - lastGlobalErrorAt.current < 1000) return;
      lastGlobalErrorAt.current = Date.now();
      notifyError(error, "Something went wrong. Please try again.");
    };
    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      const error = event.reason;
      if (error && typeof error === "object") {
        if (handledErrors.current.has(error)) return;
        handledErrors.current.add(error);
      }
      if (Date.now() - lastGlobalErrorAt.current < 1000) return;
      lastGlobalErrorAt.current = Date.now();
      notifyError(error, "Something went wrong. Please try again.");
    };

    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onUnhandledRejection);

    return () => {
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onUnhandledRejection);
      timers.current.forEach((timer) => window.clearTimeout(timer));
      timers.current.clear();
    };
  }, [notify, notifyError]);

  return (
    <NotificationContext.Provider value={{ notify, notifyError }}>
      {children}
      <div className="notification-viewport" aria-label="Notifications">
        {notifications.map(({ id, message, type }) => {
          const Icon = notificationIcons[type];
          return (
            <div
              className={`notification-toast notification-${type}`}
              key={id}
              role="status"
              aria-live={type === "error" ? "assertive" : "polite"}
            >
              <Icon size={19} aria-hidden="true" />
              <span>{message}</span>
              <button
                type="button"
                onClick={() => dismiss(id)}
                aria-label="Dismiss notification"
              >
                <X size={17} />
              </button>
            </div>
          );
        })}
      </div>
    </NotificationContext.Provider>
  );
}

export function useNotifications() {
  const context = useContext(NotificationContext);
  if (!context) {
    throw new Error("useNotifications must be used inside NotificationProvider");
  }
  return context;
}
