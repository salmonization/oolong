import {Bindings} from './types';

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function getSiteName(env: Bindings): string {
  return env.SITE_NAME?.trim() || 'oolong';
}

export function getSourceUrl(env: Bindings): string {
  return env.SOURCE_URL?.trim() || 'https://github.com/salmonization/oolong';
}

export function getMailFrom(env: Bindings): string {
  return env.MAIL_FROM?.trim() || `${getSiteName(env)} <noreply@example.com>`;
}

export function renderSignupEmail(
  siteName: string,
  username: string,
  verifyLink: string,
): {subject: string; html: string; text: string} {
  const safeSite = escapeHtml(siteName);
  const safeUser = escapeHtml(username);
  const safeLink = escapeHtml(verifyLink);
  return {
    subject: `Verify your registration - ${siteName}`,
    html: `<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
  <h2>Welcome to ${safeSite}</h2>
  <p>Hi ${safeUser},</p>
  <p>Please open the link below to verify your email address and complete your registration:</p>
  <p><a href="${safeLink}">${safeLink}</a></p>
  <p>This link expires in 24 hours. If you did not sign up, you can ignore this email.</p>
</div>`,
    text: `Welcome to ${siteName}\n\nHi ${username},\n\nOpen this link to verify your email and complete registration (expires in 24 hours):\n${verifyLink}\n`,
  };
}

export function renderEmailChangeEmail(
  siteName: string,
  username: string,
  verifyLink: string,
): {subject: string; html: string; text: string} {
  const safeSite = escapeHtml(siteName);
  const safeUser = escapeHtml(username);
  const safeLink = escapeHtml(verifyLink);
  return {
    subject: `Verify your new email - ${siteName}`,
    html: `<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
  <h2>Verify your email</h2>
  <p>Hi ${safeUser},</p>
  <p>Please open the link below to confirm this email address for your ${safeSite} account:</p>
  <p><a href="${safeLink}">${safeLink}</a></p>
  <p>This link expires in 24 hours. If you did not request this change, ignore this email.</p>
</div>`,
    text: `Verify your email - ${siteName}\n\nHi ${username},\n\nOpen this link to confirm your new email address (expires in 24 hours):\n${verifyLink}\n`,
  };
}

export function renderPasswordResetEmail(
  siteName: string,
  username: string,
  resetLink: string,
): {subject: string; html: string; text: string} {
  const safeSite = escapeHtml(siteName);
  const safeUser = escapeHtml(username);
  const safeLink = escapeHtml(resetLink);
  return {
    subject: `Reset your password - ${siteName}`,
    html: `<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
  <h2>Reset your password</h2>
  <p>Hi ${safeUser},</p>
  <p>We received a request to reset your ${safeSite} password. Open the link below to continue:</p>
  <p><a href="${safeLink}">${safeLink}</a></p>
  <p>This link expires in 15 minutes. If you did not request a reset, ignore this email.</p>
</div>`,
    text: `Reset your password - ${siteName}\n\nHi ${username},\n\nOpen this link to reset your password (expires in 15 minutes):\n${resetLink}\n`,
  };
}

export async function sendEmail(
  env: Bindings,
  to: string,
  email: {subject: string; html: string; text: string},
): Promise<boolean> {
  const apiKey = env.RESEND_API_KEY?.trim();
  const from = getMailFrom(env);

  if (!apiKey) {
    // Development mode: log email content instead of sending via Resend.
    console.log(
      `[dev-mail] to=${to} from=${from} subject=${JSON.stringify(email.subject)}\n${email.text}`,
    );
    return true;
  }

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [to],
        subject: email.subject,
        html: email.html,
        text: email.text,
      }),
    });
    if (!res.ok) {
      const errText = await res.text();
      console.error(`Resend API error (${res.status}): ${errText}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error('Resend fetch failed:', err);
    return false;
  }
}
