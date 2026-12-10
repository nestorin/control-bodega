const BACK_FALLBACKS: Record<string, string> = {
  "evidencia-detalle": "evidencias",
  "tarima-detalle": "escanear-qr",
  "editar-recepcion": "recepciones",
  "nueva-step1": "captura-evidencia",
  "nueva-step2": "nueva-step1",
  "captura-tarima": "nueva-step2",
  completada: "recepciones",
  "captura-documento-final": "captura-tarima",
  impresion: "recepciones",
  "etiquetado-nuevo": "etiquetado-dashboard",
  "etiquetado-entregar": "etiquetado-dashboard",
  "etiquetado-recibir": "etiquetado-dashboard",
  "etiquetado-conciliar": "etiquetado-dashboard",
};

export function getScreenBackFallback(screen: string): string {
  return BACK_FALLBACKS[screen] ?? "home";
}

export function pushScreenHistory(history: string[], nextScreen: string): string[] {
  const current = history.at(-1);
  if (current === nextScreen) return history;
  if (nextScreen === "home") return ["home"];
  if (history.at(-2) === nextScreen) return history.slice(0, -1);
  return [...history, nextScreen];
}

export function popScreenHistory(
  history: string[],
  currentScreen: string,
): { screen: string; history: string[] } {
  const normalized = pushScreenHistory(history, currentScreen);
  if (normalized.length > 1) {
    const nextHistory = normalized.slice(0, -1);
    return { screen: nextHistory.at(-1) ?? "home", history: nextHistory };
  }
  const fallback = getScreenBackFallback(currentScreen);
  return { screen: fallback, history: [fallback] };
}
