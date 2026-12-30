import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import path from 'path';
import { fileURLToPath } from 'url';
import db from './db/index.js';
import webhookRoutes from './routes/webhook.js';
import apiRoutes from './routes/api.js';
import serviceRoutes from './routes/services.js';
import { registerAuth } from './auth.js';
import { loadRules } from './rules/engine.js';
import { startAllAgents } from './agents/index.js';
import { startTelegramRetries } from './notifiers/telegram.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const fastify = Fastify({
  logger: {
    transport: {
      target: 'pino-pretty',
      options: { colorize: true }
    }
  }
});

// Must come before the routes it protects
registerAuth(fastify);

// Serve static dashboard
fastify.register(fastifyStatic, {
  root: path.join(__dirname, '..', 'public'),
  prefix: '/'
});

// Register routes
fastify.register(webhookRoutes, { prefix: '/webhook' });
fastify.register(apiRoutes, { prefix: '/api' });
fastify.register(serviceRoutes, { prefix: '/api/services' });

// Health check
fastify.get('/health', async () => ({ status: 'ok', timestamp: Date.now() }));

const start = async () => {
  try {
    // Load rules from yaml
    await loadRules();

    // Start polling agents
    startAllAgents();
    startTelegramRetries();

    const port = parseInt(process.env.PORT || '3000', 10);
    await fastify.listen({ port, host: '0.0.0.0' });
    fastify.log.info(`Homelert running on port ${port}`);
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
};

start();
