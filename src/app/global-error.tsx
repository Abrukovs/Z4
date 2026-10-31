"use client";

/**
 * Корневой error-boundary (глобальный).
 *
 * Ловит ошибки, которые всплывают до самого верха дерева —
 * включая падения гидратации или загрузки чанков в проде.
 * Показывает аккуратный экран с кнопкой перезагрузки вместо
 * белой страницы.
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const isChunkError = /chunk/i.test(error.message ?? "");

  return (
    <html lang="ru">
      <body className="min-h-screen bg-zinc-50 text-zinc-900 antialiased">
        <div className="flex min-h-screen flex-col items-center justify-center gap-6 p-6 text-center">
          <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-zinc-900 text-2xl text-white">
            ⚠️
          </div>
          <div className="space-y-2">
            <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">
              Что-то пошло не так
            </h1>
            <p className="max-w-md text-sm leading-relaxed text-zinc-500">
              {isChunkError
                ? "Обновилась версия сайта — нужно перезагрузить страницу, чтобы подхватить свежие файлы."
                : "Произошла непредвиденная ошибка. Попробуйте перезагрузить страницу — в большинстве случаев это помогает."}
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="inline-flex h-11 items-center justify-center rounded-xl bg-zinc-900 px-6 text-sm font-medium text-white transition-colors hover:bg-zinc-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-900"
            >
              Перезагрузить страницу
            </button>
            <button
              type="button"
              onClick={reset}
              className="inline-flex h-11 items-center justify-center rounded-xl border border-zinc-200 bg-white px-6 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-400"
            >
              Попробовать снова
            </button>
          </div>
        </div>
      </body>
    </html>
  );
}
