import { config } from './config.js';
import { buildServer } from './server.js';

const { app } = await buildServer();

// Ein vergessener Fehler in einer Hintergrundaufgabe darf nicht den ganzen Server beenden (Node beendet den Prozess
// sonst bei einer unbehandelten Promise-Ablehnung) – protokollieren und weiterlaufen.
process.on('unhandledRejection', (reason) => {
  app.log.error({ err: reason }, 'Unbehandelte Promise-Ablehnung');
});
// Letzte Absicherung für synchrone Fehler in Event-Listenern (WebSocket, Timer) mit Fremddaten: protokollieren
// statt den ganzen Server (und alle laufenden Anrufe) zu beenden. Die Ursachen werden einzeln abgefangen.
process.on('uncaughtException', (err) => {
  app.log.error({ err }, 'Unbehandelte Ausnahme');
});

try {
  await app.listen({ port: config.port, host: config.host });
  app.log.info(`${config.appName} läuft auf ${config.publicUrl}`);
} catch (err) {
  app.log.error(err);
  process.exit(1);
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    app.log.info(`${signal} empfangen – fahre herunter`);
    await app.close().catch(() => undefined);
    process.exit(0);
  });
}
