import {Hono} from 'hono';
import {AppEnv} from './types';

// Stub for T2b (mounted at /api/agent/v1).
const agent = new Hono<AppEnv>();

agent.all('*', c => c.json({error: 'Not Implemented'}, 501));

export default agent;
