/**
 * PM2-Konfiguration (Alternative zu systemd).
 *
 *   pm2 start deploy/pm2/ecosystem.config.cjs
 *   pm2 save
 *   pm2 startup      # einmalig: PM2 nach Server-Neustart automatisch starten (Befehl ausführen, den PM2 ausgibt)
 *
 * WICHTIG: exec_mode "fork" mit genau EINER Instanz. Der Cluster-Modus würde
 * mehrere Gateway-Verbindungen mit demselben Token öffnen (doppelte Events,
 * doppelte TempVoice-Kanäle, unnötige IDENTIFY-Aufrufe) und parallel in
 * dieselbe data/db.json schreiben.
 */
module.exports = {
    apps: [
        {
            name: 'wintercraft-ticket',
            script: 'main.js',
            cwd: __dirname + '/../..',
            exec_mode: 'fork',
            instances: 1,
            autorestart: true,
            // Wachsender Abstand zwischen Neustarts (schont das IDENTIFY-Kontingent)
            exp_backoff_restart_delay: 2000,
            max_restarts: 20,
            min_uptime: '60s',
            // Exit-Code 78 = Konfigurationsfehler → nicht neu starten
            stop_exit_codes: [78],
            kill_timeout: 40000,
            env: {
                NODE_ENV: 'production',
            },
        },
    ],
};
