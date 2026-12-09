import type { Lexicon } from './types.js';

/**
 * Spanish, written with its accents off, as `forMatching` leaves it: a mail
 * that says "código" meets the word "codigo". The first lexicon added after
 * English and Chinese, and the proof that adding one is adding a file.
 */
export const es: Lexicon = {
  lang: 'es',
  codeWords: [
    'codigo de verificacion', 'codigo de seguridad', 'codigo de acceso', 'codigo de inicio de sesion',
    'codigo unico', 'contrasena temporal', 'contrasena de un solo uso', 'otp',
  ],
  subjectCode: /\b(?:codigo|codigos|otp|clave)\b/i,
  subjectWithCode: /^[a-z0-9]{4,10}\s+es tu [^\n:]{0,40}\bcodigo\b/i,
  strongLabels: [
    'codigo de verificacion', 'codigo de seguridad', 'codigo de acceso', 'codigo de inicio de sesion',
    'codigo unico', 'contrasena temporal', 'contrasena de un solo uso', 'otp',
  ],
  weakLabels: ['codigo', 'contrasena', 'clave'],
  announcement: /\b(?:usa|introduce|escribe)\s+(?:el\s+)?(?:siguiente\s+)?codigo\b/i,
  expiry: /expira|caduca|\bminutos?\b|\bhoras?\b/i,
  lifetime: { pattern: /\b(?<n>\d{1,3})\s*(?<unit>minutos?|horas?|dias?)\b/i, units: { minuto: 1, minutos: 1, hora: 60, horas: 60, dia: 1440, dias: 1440 } },
  subjectLink: /(?:restablecer|restablece|cambiar|cambia|recuperar|recupera)\s+(?:tu\s+|la\s+)?contrasena|enlace\s+(?:magico|de\s+inicio\s+de\s+sesion)/i,
  subjectNotLink: /^\s*re\s*:|exitosamente|se ha (?:restablecido|cambiado)|ha sido (?:restablecida|cambiada)/i,
};
