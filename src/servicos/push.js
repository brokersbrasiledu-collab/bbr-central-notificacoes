/**
 * Serviço de push — a ponte entre o backend e os servidores do Google
 * (FCM, para Android/Chrome) e da Apple (APNs, para iPhone/Safari).
 *
 * A biblioteca `web-push` cuida do protocolo Web Push: assina a
 * requisição com as chaves VAPID e criptografa o payload com as chaves
 * da subscription do aparelho. Não passa por Meta e não tem custo.
 */
import webpush from 'web-push';
import { db } from '../db/index.js';
import { config } from '../config.js';
import { paraNotificacao } from './modelo.js';

let configurado = false;

/** Aplica as chaves VAPID na biblioteca. Chamado na subida do servidor. */
export function configurarVapid() {
  if (!config.vapid.publica || !config.vapid.privada) return false;
  webpush.setVapidDetails(config.vapid.assunto, config.vapid.publica, config.vapid.privada);
  configurado = true;
  return true;
}

export const vapidPronto = () => configurado;

/**
 * Traduz o "público alvo" numa lista de aparelhos.
 *
 * A categoria NÃO entra nesta conta: ela é só a etiqueta do aviso. Quem
 * recebe o quê se decide aqui, pelo público — e é por setor que o time é
 * segmentado.
 *
 * Formatos aceitos em `publico`:
 *   "todos"                  → todo mundo ativo
 *   "admin" / "operador"...  → um ou mais níveis, separados por vírgula
 *   "setor:2" / "setor:2,5"  → um ou mais setores
 *   "usuarios:3,7"           → usuários específicos por id
 *
 * Em cima do público entra um filtro só: quem silenciou aquela categoria
 * nas próprias preferências.
 */
export function aparelhosDoPublico(publico = 'todos', tipo = null) {
  const alvo = String(publico || 'todos').trim();

  // Quem silenciou este tipo sai do envio. A notificação continua no
  // histórico: o filtro é só do push, não do que o time consegue ver.
  const semSilenciados = tipo
    ? ` AND NOT EXISTS (
          SELECT 1 FROM preferencias_tipo p
           WHERE p.usuario_id = u.id AND p.tipo = @tipoSilenciado)`
    : '';

  const base = `
    SELECT a.id, a.endpoint, a.p256dh, a.auth, a.usuario_id
      FROM aparelhos a
      JOIN usuarios u ON u.id = a.usuario_id
     WHERE u.ativo = 1${semSilenciados}`;

  const comuns = tipo ? { tipoSilenciado: tipo } : {};

  if (alvo === 'todos' || alvo === '') {
    return db.prepare(base).all(comuns);
  }

  // "setor:3" ou "setor:3,5" — manda só para os times escolhidos.
  if (alvo.startsWith('setor:')) {
    const ids = alvo
      .slice('setor:'.length)
      .split(',')
      .map((n) => Number(n.trim()))
      .filter(Number.isInteger);
    if (!ids.length) return [];
    const marcadores = ids.map((_, i) => `@setor${i}`).join(',');
    const params = Object.fromEntries(ids.map((v, i) => [`setor${i}`, v]));
    // Basta pertencer a UM dos setores escolhidos.
    return db
      .prepare(
        `${base} AND EXISTS (
            SELECT 1 FROM usuario_setores us
             WHERE us.usuario_id = u.id AND us.setor_id IN (${marcadores}))`
      )
      .all({ ...comuns, ...params });
  }

  if (alvo.startsWith('usuarios:')) {
    const ids = alvo
      .slice('usuarios:'.length)
      .split(',')
      .map((n) => Number(n.trim()))
      .filter(Number.isInteger);
    if (!ids.length) return [];
    const marcadores = ids.map((_, i) => `@id${i}`).join(',');
    const params = Object.fromEntries(ids.map((v, i) => [`id${i}`, v]));
    return db.prepare(`${base} AND u.id IN (${marcadores})`).all({ ...comuns, ...params });
  }

  const niveis = alvo
    .split(',')
    .map((n) => n.trim().toLowerCase())
    .filter((n) => ['admin', 'operador', 'membro'].includes(n));
  if (!niveis.length) return [];
  const marcadores = niveis.map((_, i) => `@nivel${i}`).join(',');
  const params = Object.fromEntries(niveis.map((v, i) => [`nivel${i}`, v]));
  return db.prepare(`${base} AND u.nivel IN (${marcadores})`).all({ ...comuns, ...params });
}

/** Remove do banco um aparelho cuja inscrição o serviço de push recusou. */
function descartarAparelho(id) {
  db.prepare('DELETE FROM aparelhos WHERE id = ?').run(id);
}

/**
 * Envia o payload para uma lista de aparelhos.
 * Devolve { entregues, falhas, removidos }.
 *
 * Códigos 404 e 410 significam "essa inscrição morreu" (app desinstalado,
 * permissão revogada). Nesse caso limpamos o registro para não acumular lixo.
 */
export async function enviarParaAparelhos(aparelhos, payload) {
  if (!configurado) throw new Error('VAPID não configurado — rode "npm run vapid".');

  const corpo = JSON.stringify(payload);
  let entregues = 0;
  let falhas = 0;
  let removidos = 0;

  const resultados = await Promise.allSettled(
    aparelhos.map((ap) =>
      webpush.sendNotification(
        { endpoint: ap.endpoint, keys: { p256dh: ap.p256dh, auth: ap.auth } },
        corpo,
        { TTL: 60 * 60 * 24, urgency: 'high' }
      )
    )
  );

  resultados.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      entregues++;
      return;
    }
    falhas++;
    const status = r.reason?.statusCode;
    if (status === 404 || status === 410) {
      descartarAparelho(aparelhos[i].id);
      removidos++;
    } else {
      console.error(
        `[push] falha no aparelho ${aparelhos[i].id} (status ${status ?? '?'}):`,
        r.reason?.body || r.reason?.message || r.reason
      );
    }
  });

  return { entregues, falhas, removidos };
}

/**
 * Fluxo completo: grava no histórico e dispara o push.
 *
 * Grava primeiro para que a notificação exista na linha do tempo mesmo
 * que a entrega falhe — o histórico é a fonte de verdade.
 */
export async function publicarNotificacao({
  titulo,
  texto,
  tipo = 'aviso',
  origem = 'manual',
  publico = 'todos',
  webhookId = null,
  criadaPor = null,
  payload = null,
  // Avisos com a mesma tag se substituem na tela do celular. Sem ela, cada
  // aviso fica com o seu lugar. O histórico não muda: guarda todos.
  tag = null,
}) {
  const info = db
    .prepare(
      `INSERT INTO notificacoes
         (titulo, texto, tipo, origem, webhook_id, criada_por, publico, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      titulo,
      texto,
      tipo,
      origem,
      webhookId,
      criadaPor,
      publico,
      payload ? JSON.stringify(payload) : null
    );

  const id = info.lastInsertRowid;
  const aparelhos = aparelhosDoPublico(publico, tipo);

  let resultado = { entregues: 0, falhas: 0, removidos: 0 };
  if (aparelhos.length) {
    try {
      resultado = await enviarParaAparelhos(aparelhos, {
        id,
        titulo,
        // A notificação nativa recebe o texto limpo (sem os asteriscos de
        // negrito). O histórico, gravado acima, mantém o original.
        texto: paraNotificacao(texto),
        tipo,
        origem,
        url: `${config.appUrl}/#/historico`,
        criada_em: new Date().toISOString(),
        ...(tag ? { tag } : {}),
      });
    } catch (erro) {
      console.error('[push] erro geral no envio:', erro.message);
    }
  }

  db.prepare('UPDATE notificacoes SET entregues = ?, falhas = ? WHERE id = ?').run(
    resultado.entregues,
    resultado.falhas,
    id
  );

  const notificacao = db.prepare('SELECT * FROM notificacoes WHERE id = ?').get(id);
  return { notificacao, ...resultado, aparelhosAlvo: aparelhos.length };
}
