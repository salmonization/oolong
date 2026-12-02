import {Hono} from 'hono';
import {AppEnv} from './types';

// Stub for T2b (mounted at /sub).
const sub = new Hono<AppEnv>();

sub.all('*', c => c.text('Not Implemented', 501));

export default sub;
