import {Hono} from 'hono';
import agent from './agent';
import auth from './auth';
import me from './me';
import {rules, template} from './mihomo';
import {csrfMiddleware, securityHeadersMiddleware} from './middleware';
import admin from './admin';
import sub from './sub';
import {AppEnv} from './types';

const app = new Hono<AppEnv>();

// Security headers (CSP, X-Content-Type-Options, Referrer-Policy, X-Frame-Options)
app.use('*', securityHeadersMiddleware);

// CSRF protection on browser state-changing API routes (skips /api/agent/v1/*)
app.use('/api/*', csrfMiddleware);

// Mount component routes
app.route('/', auth);
app.route('/api/me', me);
app.route('/api/admin/template', template);
app.route('/api/admin', admin);
app.route('/api/mod/rules', rules);
app.route('/api/agent/v1', agent);
app.route('/sub', sub);

// Static assets fallback (populated by T4 in dash/public/)
app.get('/*', async c => {
  if (c.env.ASSETS) {
    const response = await c.env.ASSETS.fetch(c.req.raw);
    if (response.status !== 404) {
      return response;
    }
  }
  return c.notFound();
});

app.notFound(c => {
  const path = new URL(c.req.url).pathname;
  const accept = c.req.header('Accept') ?? '';
  if (path.startsWith('/api/') || accept.includes('application/json')) {
    return c.json({error: 'Not Found'}, 404);
  }
  return c.text('Not Found', 404);
});

app.onError((err, c) => {
  console.error('Unhandled error:', err.message);
  return c.json({error: 'Internal Server Error'}, 500);
});

export default app;
