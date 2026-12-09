import type { Fixture } from '../types.js';

/** Sample mail in Spanish, accents on, as its senders write it. Codes and addresses are made up. */
export const es: Fixture[] = [
  {
    name: 'Un código de verificación, con acentos',
    subject: 'Código de verificación',
    text: 'Tu código de verificación es 482913. Caduca en 10 minutos.',
    kind: 'code',
    code: '482913',
  },
  {
    name: 'Restablecer la contraseña',
    subject: 'Restablece tu contraseña',
    text: 'Para restablecer tu contraseña, abre este enlace:\nhttps://cuentas.ejemplo.com/reset/3f9a1c0e7b2d4e6f8a0b1c2d3e4f5a6b\nEl enlace expira en 30 minutos.',
    kind: 'link',
    link: true,
  },
];
