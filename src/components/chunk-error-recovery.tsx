"use client";

import { useEffect } from "react";

/**
 * Самовосстановление после ChunkLoadError.
 *
 * В dev-режиме (Turbopack) при пересборке хэши чанков меняются,
 * и уже открытая вкладка может ссылаться на несуществующий чанк
 * (`Failed to load chunk /_next/static/chunks/...`).
 * Вместо белого экрана молча перезагружаем страницу — после
 * перезагрузки браузер получает свежий HTML с актуальными хэшами.
 *
 * Защита от цикла: не чаще одного раза в 30 секунд на сессию вкладки.
 */
const CHUNK_ERROR_PATTERNS = [
  /ChunkLoadError/i,
  /Failed to load chunk/i,
  /Loading chunk \d+ failed/i,
  /Loading CSS chunk \d+ failed/i,
  /Failed to fetch dynamically imported module/i,
  /Importing a module script failed/i,
  /error in dynamic import/i,
  /Unable to preload CSS/i,
];

const RELOAD_KEY = "__chunk_reload_ts__";
const RELOAD_COOLDOWN_MS = 30_000;

function isChunkError(message: unknown): boolean {
  if (typeof message !== "string") return false;
  return CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

export function ChunkErrorRecovery() {
  useEffect(() => {
    if (typeof window === "undefined") return;

    const tryReload = (rawMessage: unknown) => {
      const message =
        typeof rawMessage === "string"
          ? rawMessage
          : rawMessage instanceof Error
            ? rawMessage.message
            : String(rawMessage ?? "");

      if (!isChunkError(message)) return;

      const last = Number(sessionStorage.getItem(RELOAD_KEY) || 0);
      const now = Date.now();
      if (now - last < RELOAD_COOLDOWN_MS) return; // уже пробовали — не зацикливаемся

      sessionStorage.setItem(RELOAD_KEY, String(now));
      // Полная перезагрузка, минуя кэш разметки
      window.location.reload();
    };

    const onError = (event: ErrorEvent) => {
      tryReload(event.message);
    };

    // dynamic import() фейлится как promise rejection, а не как ErrorEvent
    const onRejection = (event: PromiseRejectionEvent) => {
      tryReload(event.reason);
    };

    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);

    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, []);

  return null;
}
