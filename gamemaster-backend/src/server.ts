import 'dotenv/config';
import 'reflect-metadata';
import fs from 'fs';
import path from 'path';
import { AppDataSource } from './data-source.js';
/**
 * [DEV SENIOR] Point d'entrée principal du backend GameMaster L5R
 * - Structure modulaire, sécurité renforcée, gestion des erreurs et du temps réel.
 * - Respecter la séparation des responsabilités et documenter toute évolution majeure.
 */

// [ARCHITECTURE] Import des dépendances principales (Express, HTTP, Socket.io, CORS)
import express from 'express';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import http from 'http';
import { Server as SocketIOServer } from 'socket.io';
import cors from 'cors';


import roomRoutes from './routes/room.routes.js';
import referenceRoutes from './routes/referenceRoutes.js';
import scenarioRoutes from './routes/scenarioRoutes.js';
import frontendRoutes from './routes/frontendRoutes.js';
import authRoutes, { loginHandler } from './routes/authRoutes.js';
import { loginLimiter } from './middleware/authLimiters.js';
import { apiAuthGate, requireRole } from './middleware/requireAuth.js';
import realtimeRoutes from './routes/realtimeRoutes.js';
import tableRoutes from './routes/tableRoutes.js';
import { startRealtime, stopRealtime } from './realtime/index.js';
import { collectStartupWarnings } from './startupChecks.js';
import { formatDbError, initializeWithRetry } from './dbDiagnostics.js';
import { decideDbSsl } from './dbSsl.js';
import { schemaDrift } from './dbMigrations.js';
import pnjRoutes from './routes/pnjRoutes.js';
import socketHandler from './services/socketHandler.js';
import { home } from './controllers/HomeController.js';
import { AuthService } from './services/authService.js';


// [SECURITE] Import des middlewares de sécurité et d'authentification WebSocket
import { helmetConfig, apiLimiter, strictLimiter, sanitizeData, validateOrigin, securityLogger, requestSizeLimit } from './middleware/security.js';
import wsAuth from './middleware/wsAuth.js';

// [INITIALISATION] Création de l'application Express et du serveur HTTP
// [DEMARRAGE] Avertissements de configuration dangereuse (ne bloquent jamais le démarrage)
for (const warning of collectStartupWarnings(process.env)) {
  console.warn(`[CONFIG] ${warning}`);
}

const app = express();
const server = http.createServer(app);

// [EXPORT] Export de l'instance Express pour les tests ou l'intégration
export default app;

// [INFRA] Active le mode proxy pour récupérer l'IP réelle derrière un reverse proxy
app.set('trust proxy', true);


// [SECURITE] Définition dynamique des origines autorisées pour CORS via .env
const allowedOrigins = (process.env.ALLOWED_ORIGINS || "").split(",").map(o => o.trim()).filter(o => o);

// [LOG] Affichage des origines CORS configurées pour vérification en dev
console.log(`CORS configuré pour: ${allowedOrigins.join(', ')}`);

// [TEMPS REEL] Initialisation de Socket.io avec CORS strict et paramètres de sécurité WebSocket
const io = new SocketIOServer(server, {
  cors: {
    origin: validateOrigin(allowedOrigins),
    methods: ["GET", "POST"],
    credentials: true
  },
  pingTimeout: parseInt(process.env.WS_TIMEOUT ?? '60000'), 
  pingInterval: parseInt(process.env.WS_HEARTBEAT_INTERVAL ?? '30000'),
  maxHttpBufferSize: 1e6, // 1MB max par message
  transports: ['websocket', 'polling'], // Préférer websocket
  allowEIO3: false // Désactiver les anciennes versions
});

// [SECURITE] Authentification Socket.IO : obligatoire en production, permissive pour les guests en développement.
io.use(wsAuth.middlewareSocketIO());

// ============================================
// [SECURITE] Middlewares HTTP : headers, CORS, rate limiting, sanitization
// ============================================

// [SECURITE] Activation de Helmet pour renforcer les headers HTTP (désactivable via env)
if (process.env.HELMET_ENABLED !== 'false') {
  app.use(helmetConfig);
}

// [SECURITE] CORS strict pour limiter les origines et méthodes autorisées
app.use(cors({
  origin: validateOrigin(allowedOrigins),
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  exposedHeaders: ['X-Total-Count'],
  maxAge: 86400 // Cache preflight 24h
}));

// [SECURITE] Limitation stricte de la taille des payloads pour éviter les attaques DoS
app.use(express.json({ limit: requestSizeLimit }));
app.use(express.urlencoded({ extended: true, limit: requestSizeLimit }));

import { hppMiddleware } from './middleware/security.js';
// [SECURITE] Protection contre HTTP Parameter Pollution (HPP)
app.use(hppMiddleware);
// [SECURITE] Nettoyage des données entrantes pour éviter les injections
if (Array.isArray(sanitizeData) && sanitizeData.length > 0) {
  app.use(...sanitizeData);
}

// [MONITORING] Logger de sécurité pour tracer toutes les requêtes et détecter les comportements suspects
app.use(securityLogger);

// [SECURITE] Rate limiting global sur toutes les routes API pour limiter les abus
app.use('/api', apiLimiter);

// [SECURITE] Portail d'authentification : tout /api exige un JWT valide, sauf /health, /ping et /auth/*.
// Liste blanche (voir isPublicApiRoute) : une route ajoutée plus tard est protégée par défaut.
app.use('/api', apiAuthGate);

// [INFRA] Mise à disposition des fichiers statiques (favicon, assets, etc.)
app.use(express.static('public'));

// ============================================
// [ROUTAGE] Définition des routes API et des endpoints principaux
// ============================================

// [ROUTAGE] Endpoint d'authentification (rate limit allégé)
app.use('/api/auth', authRoutes);

// [ROUTAGE] Temps réel Mercure : jeton d'abonnement (JWT requis, voir realtimeRoutes)
app.use('/api/realtime', realtimeRoutes);

// [ROUTAGE] Actions de table (chat, jets de dés, scène, resynchronisation) : écrivent dans le journal d'événements
app.use('/api/tables', tableRoutes);

// [ROUTAGE] API PNJ/lore, après la chaîne de sécurité HTTP.
app.use('/api/pnj', pnjRoutes);

// [ROUTAGE] Endpoints rooms et scenarios avec rate limiting strict pour éviter le spam
app.use('/api/rooms', strictLimiter);
app.use('/api/rooms', roomRoutes);
app.use('/api/scenarios', strictLimiter);
// Les scénarios contiennent des secrets de MJ (PNJ, intrigues) et n'ont pas de propriétaire : rôle GM requis.
app.use('/api/scenarios', requireRole('GM'), scenarioRoutes);


// [ROUTAGE] Endpoints pour les pages statiques et la documentation de référence
app.use('/api/reference', referenceRoutes);
app.use('/api/frontend', frontendRoutes);
// Compatibility alias: ancien front-end qui envoie en POST sur /login
// Pour éviter de modifier le front existant, on expose un alias
app.options('/login', (req: Request, res: Response) => {
  // Permettre le preflight CORS
  res.sendStatus(204);
});
app.post('/login', loginLimiter, loginHandler);
// [ROUTAGE] Route d'accueil
app.get('/', home);

// [MONITORING] Endpoint de health check pour le monitoring et l'orchestration
app.get('/api/health', (req: Request, res: Response) => {
  res.json({
    status: 'healthy',
    message: 'Serveur GameMaster L5R opérationnel',
    timestamp: new Date().toISOString(),
    version: '1.0.0',
    environment: process.env.NODE_ENV || 'development'
  });
});

// [PING] Endpoint pour garder l'API réveillée (utilisé par des services de ping ou uptime)
app.get('/api/ping', (req: Request, res: Response) => {
  res.status(200).json({ pong: true, timestamp: new Date().toISOString() });
});

// [MONITORING] Statistiques serveur : réservées au rôle GM (après le portail d'authentification)
app.get('/api/stats', requireRole('GM'), (req: Request, res: Response) => {
  const stats = {
    websocket: wsAuth.getConnectionStats(),
    timestamp: new Date().toISOString()
  };
  res.json({
    success: true,
    stats: stats
  });
});

// [TEMPS REEL] Initialisation du handler WebSocket pour la gestion des connexions et des événements
socketHandler(io, wsAuth);

// ============================================
// [ROBUSTESSE] Gestion globale des erreurs HTTP et des routes non trouvées
// ============================================

// [ROBUSTESSE] Middleware global de gestion des erreurs : log serveur + réponse adaptée côté client
app.use((err: any, req: Request, res: Response, next: NextFunction) => {
  // Logging détaillé côté serveur (toujours visible dans les logs Render)
  console.error('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.error('Erreur serveur:', err.message);
  console.error('Route:', req.method, req.path);
  console.error('Query:', JSON.stringify(req.query));
  console.error('Stack:', err.stack);
  console.error('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  // Ne jamais exposer les détails d'erreur en production (côté client)
  const errorResponse = {
    success: false,
    message: process.env.NODE_ENV === 'production' 
      ? 'Une erreur est survenue' 
      : err.message
  };
  res.status(err.status || 500).json(errorResponse);
});

// [ROBUSTESSE] Middleware pour les routes non trouvées (404)
app.use((req: Request, res: Response) => {
  res.status(404).json({
    success: false,
    message: 'Route non trouvée',
    path: req.path
  });
});

// ============================================
// [INFRA] Démarrage du serveur HTTP et gestion des logs de configuration
// ============================================

const PORT = process.env.PORT || 3000;


// [BDD] Initialisation de la connexion PostgreSQL via TypeORM
initializeWithRetry(AppDataSource, {
  attempts: Number(process.env.DB_CONNECT_RETRIES) || 5,
  delayMs: Number(process.env.DB_CONNECT_RETRY_DELAY_MS) || 3000,
  onRetry: (error, attempt, attempts, waitMs) => {
    console.warn(`[DB] Connexion impossible (tentative ${attempt}/${attempts}) : ${(error as Error)?.message ?? error}. Nouvel essai dans ${Math.round(waitMs / 1000)} s...`);
  },
})
  .then(() => {
    console.log(' Connexion à la base de données PostgreSQL réussie !');
    startRealtime(AppDataSource);
    // Avertit si la base n'est pas conforme aux entités (migration oubliée). Ne bloque jamais le démarrage.
    if (process.env.DB_SYNCHRONIZE !== 'true') {
      schemaDrift(AppDataSource)
        .then((diff) => {
          if (diff.length > 0) console.warn(`[DB] Le schéma de la base diffère des entités (${diff.length} requête(s) en attente). Lance : npm run db:status puis npm run db:generate`);
        })
        .catch((e) => console.warn('[DB] Vérification du schéma impossible :', (e as Error).message));
    }
    server.listen(PORT, () => {
      console.log('');
      console.log('====================================');
      console.log('  SERVEUR GAMEMASTER L5R SÉCURISÉ');
      console.log('====================================');
      console.log(`Environnement: ${process.env.NODE_ENV || 'development'}`);
      console.log(`Port: ${PORT}`);
      console.log(`CORS: ${allowedOrigins.length} origine(s) autorisée(s)`);
      console.log(`Helmet: ${process.env.HELMET_ENABLED !== 'false' ? 'Activé' : 'Désactivé'}`);
      console.log(`Rate Limit: ${process.env.RATE_LIMIT_MAX_REQUESTS || 100} req/${process.env.RATE_LIMIT_WINDOW_MS || 900000}ms`);
      console.log(`WebSocket Auth: ${process.env.NODE_ENV === 'production' ? 'JWT obligatoire' : 'JWT ou guest de développement'}`);
      const apiBaseUrl = process.env.NODE_ENV === 'production'
        ? 'https://gm-l5r.onrender.com'
        : `http://localhost:${PORT}`;
      console.log(`API: ${apiBaseUrl}/api`);
      console.log(`Health: ${apiBaseUrl}/api/health`);
      console.log(`Stats: ${apiBaseUrl}/api/stats`);
      console.log('====================================');
      console.log('');
    });
  })
  .catch((error) => {
    const logDir = path.resolve(process.cwd(), 'log');
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir);
    }
    const logPath = path.join(logDir, 'db-error.log');
    const errorMsg = [
      '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
      'Erreur de connexion à la base de données :',
      ...formatDbError(
        error,
        process.env.DATABASE_URL,
        (() => {
          const d = decideDbSsl(process.env.DATABASE_URL ?? '', process.env);
          return d.enabled ? `activé (${d.reason})` : 'désactivé';
        })(),
      ),
      '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    ].join('\n');
    fs.appendFileSync(logPath, errorMsg + '\n');
    console.error(errorMsg);
    if (!process.env.DATABASE_URL && (!process.env.DB_HOST || !process.env.DB_PORT || !process.env.DB_USERNAME || !process.env.DB_PASSWORD || !process.env.DB_DATABASE)) {
      console.error(' Une ou plusieurs variables d\'environnement nécessaires à la connexion sont manquantes.');
      fs.appendFileSync(logPath, ' Une ou plusieurs variables d\'environnement nécessaires à la connexion sont manquantes.\n');
    }
    process.exit(1);
  });

// [INFRA] Gestion propre des signaux d'arrêt (SIGTERM/SIGINT) pour éviter les corruptions de données
process.on('SIGTERM', () => {
  stopRealtime();
  console.log('SIGTERM reçu. Arrêt du serveur...');
  server.close(() => {
    console.log('Serveur arrêté proprement');
    process.exit(0);
  });
});

process.on('SIGINT', () => {
  stopRealtime();
  console.log('\nSIGINT reçu. Arrêt du serveur...');
  server.close(() => {
    console.log('Serveur arrêté proprement');
    process.exit(0);
  });
});
