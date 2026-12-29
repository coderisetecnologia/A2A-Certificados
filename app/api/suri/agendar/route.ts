/**
 * Etapas 7–8 — cria o agendamento no GFSIS.
 *
 * 1. Valida data/horário no fuso do negócio e o CPF. Aceita `horarioEscolhido`
 *    único (label da opção, ex. "06/11 (Sexta) 08:40") e separa data e horário.
 * 2. Idempotência sem banco: se o próximo agendamento do cliente já é o mesmo
 *    (data+horário), devolve JA_AGENDADO em vez de criar outro.
 * 3. Completa dados do cliente com o cadastro do GFSIS e ViaCEP.
 * 4. Com `numeroPedido`: POST /AgendamentoTriagem (videoconferência de pedido já
 *    enviado para a AR Única; a mesma chamada reagenda). Sem ele: POST /Agendamento.
 *    Ambos sem retry. Em timeout/5xx, confere pelo GET de próximo agendamento
 *    se foi criado antes de responder.
 */
import { z } from "zod";
import { dadosConfirmacao, mesmoAgendamento } from "@/lib/agendamento";
import {
  booleano,
  camposFaltantes,
  clienteCamposSchema,
  inteiroPositivo,
  completarEndereco,
  fromGfsis,
  mergeCliente,
  normalizarEntrada,
  textoObrigatorio,
  validarFormato,
  type DadosCliente,
} from "@/lib/cliente";
import { resolverPontoAtendimento, resolverUnidade } from "@/lib/env";
import { getRegrasNegocio } from "@/lib/settings";
import { failure, success, type HandlerResult } from "@/lib/errors";
import {
  consultarCliente,
  consultarProximoAgendamento,
  consultarSituacaoPedido,
  criarAgendamento,
  criarAgendamentoTriagem,
  GfsisError,
  type AgendamentoPayload,
} from "@/lib/gfsis";
import { maskEmail } from "@/lib/mask";
import { cleanText, formatCep, normalizeData, normalizeHorario } from "@/lib/normalize";
import { separarDataHorario } from "@/lib/horarios";
import { msg } from "@/lib/mensagens";
import { suriHandler, type SuriContext } from "@/lib/suri-handler";
import { formatDataCurta, nowInTz, toMinutes } from "@/lib/time";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const textoOpcional = z.preprocess((v) => cleanText(v), z.string().max(300).optional());

const schema = z.object({
  /** Valor único da opção escolhida (ex.: o label "06/11 (Sexta) 08:40"). Tem prioridade sobre data/horario. */
  horarioEscolhido: textoOpcional,
  data: textoOpcional,
  horario: textoOpcional,
  cliente: clienteCamposSchema.extend({ cpf: textoObrigatorio("cliente.cpf") }),
  videoconferencia: booleano,
  observacao: z.preprocess((v) => cleanText(v), z.string().max(500).optional()),
  contato: z.preprocess((v) => cleanText(v), z.string().max(200).optional()),
  identificadorPontoAtendimento: inteiroPositivo,
  /** Pedido já enviado para a AR Única: usa /AgendamentoTriagem. */
  numeroPedido: textoOpcional,
  identificadorUnidade: inteiroPositivo,
});

const VERIFICACAO_RESERVA_MS = 2_000;

function payloadAgendamento(
  c: DadosCliente,
  base: { data: string; horario: string; ponto: number; videoconferencia: boolean; observacao?: string; contato?: string },
): AgendamentoPayload {
  const cliente: AgendamentoPayload["cliente"] = { nome: c.nome, cpf: c.cpf, email: c.email };
  const opt = (k: Exclude<keyof AgendamentoPayload["cliente"], "nome" | "cpf" | "email">, v: string) => {
    if (v) cliente[k] = v;
  };
  opt("telefone", c.telefone);
  opt("logradouro", c.logradouro);
  opt("numero", c.numero || "S/N");
  opt("complemento", c.complemento);
  opt("bairro", c.bairro);
  opt("municipio", c.municipio);
  opt("uf", c.uf);
  opt("cep", c.cep ? formatCep(c.cep) : "");
  opt("codigoIbge", c.codigoIbge);
  return {
    data: base.data,
    horario: base.horario,
    identificadorPontoAtendimento: base.ponto,
    observacao: base.observacao ?? "Agendamento via WhatsApp (Suri)",
    videoconferencia: base.videoconferencia,
    contato: base.contato ?? c.nome,
    cliente,
  };
}

/**
 * Impede que um CPF reagende o pedido de outra pessoa. Só bloqueia quando o GFSIS
 * informa um documento diferente; se a consulta falhar, o GFSIS decide no POST.
 */
async function pedidoDeOutroCliente(numero: number, cpf: string, unidadeInformada: number | undefined, ctx: SuriContext): Promise<boolean> {
  try {
    const r = await consultarSituacaoPedido(
      { identificadorPedido: numero, identificadorUnidade: resolverUnidade(unidadeInformada) },
      ctx.budget,
      { timeoutMs: 2_500, retry: false },
    );
    return r.status === "ok" && !!r.pedido.documentoCliente && r.pedido.documentoCliente !== cpf;
  } catch (err) {
    if (!(err instanceof GfsisError)) throw err;
    ctx.log("agendamento.checagem_pedido_falhou", { kind: err.kind });
    return false;
  }
}

/** Após timeout/5xx do POST, verifica se o agendamento foi criado mesmo assim. */
async function verificarAposFalha(
  err: GfsisError,
  ctx: SuriContext,
  cpf: string,
  data: string,
  horario: string,
  confirmar: () => HandlerResult,
  gfsisEndpoint: string,
): Promise<HandlerResult> {
  const errorLog = {
    step: "criar_agendamento",
    gfsisEndpoint: err.endpoint || gfsisEndpoint,
    httpStatus: err.status,
    errorCode: `GFSIS_${err.kind.toUpperCase()}`,
    responseSnippet: err.snippet,
  };
  try {
    const proximo = await consultarProximoAgendamento(cpf, ctx.budget, { timeoutMs: 3_000, retry: false });
    if (mesmoAgendamento(proximo, data, horario)) {
      ctx.log("agendamento.recuperado_apos_falha", { kind: err.kind });
      const ok = confirmar();
      return { ...ok, data: { ...ok.data, idAgendamento: proximo?.id ?? "" }, errorLog: { ...errorLog, message: `${err.message} — agendamento confirmado pela verificação` } };
    }
    return failure(
      "GFSIS_INDISPONIVEL",
      msg("agendar.nao_confirmado"),
      {},
      { ...errorLog, message: `${err.message} — verificação: agendamento NÃO encontrado` },
    );
  } catch (e) {
    return failure("GFSIS_INDISPONIVEL", msg("geral.gfsis_indisponivel"), {}, {
      ...errorLog,
      message: `${err.message} — verificação também falhou: ${(e as Error).message}`,
    });
  }
}

export const POST = suriHandler("/api/suri/agendar", schema, async (input, ctx) => {
  const { tzNegocio } = await getRegrasNegocio();
  const agora = nowInTz(tzNegocio);

  const separado = input.horarioEscolhido ? separarDataHorario(input.horarioEscolhido, agora.date) : null;
  const data = separado ? separado.data : normalizeData(input.data);
  if (!data) return failure("DATA_INVALIDA", msg("agendar.data_invalida"));
  const horario = separado ? separado.horario : normalizeHorario(input.horario);
  if (!horario) return failure("HORARIO_INVALIDO", msg("agendar.horario_invalido"));

  if (data < agora.date || (data === agora.date && toMinutes(horario) <= agora.minutes)) {
    return failure("HORARIO_INDISPONIVEL", msg("agendar.horario_passou"), {
      reconsultar: true,
    });
  }

  const novo = normalizarEntrada(input.cliente.cpf, input.cliente);
  const invalido = validarFormato(novo, agora.date);
  if (invalido) return invalido;
  const cpf = novo.cpf!;
  let numeroPedido: number | null = null;
  if (input.numeroPedido) {
    const digitos = input.numeroPedido.replace(/\D/g, "");
    numeroPedido = Number(digitos);
    if (!digitos || digitos.length > 12 || numeroPedido < 1) {
      return failure("PEDIDO_INVALIDO", msg("agendar.pedido_invalido"));
    }
  }
  // A triagem é sempre por videoconferência.
  const videoconferencia = numeroPedido !== null ? true : (input.videoconferencia ?? true);
  const endpoint = numeroPedido !== null ? "POST /AgendamentoTriagem" : "POST /Agendamento";
  const ponto = resolverPontoAtendimento(input.identificadorPontoAtendimento);

<<<<<<< HEAD
  // 2. Idempotência (fluxo sem pedido): já existe agendamento igual?
  // Na triagem o próprio GFSIS reagenda sem duplicar, e o "próximo agendamento"
  // do CPF pode ser de outro pedido; por isso a chamada segue sempre.
  const jaAgendado = (id: string | null) =>
    success(
      msg("agendar.ja_agendado", { data: formatDataCurta(data), horario }),
      dadosConfirmacao({ idAgendamento: id, data, horario, videoconferencia, emailMascarado: maskEmail(novo.email) }),
      "JA_AGENDADO",
    );
  if (numeroPedido === null) {
    try {
      const proximo = await consultarProximoAgendamento(cpf, ctx.budget, { timeoutMs: 3_000, retry: false });
      if (mesmoAgendamento(proximo, data, horario)) {
        ctx.log("agendamento.ja_existente");
        return jaAgendado(proximo?.id ?? null);
      }
    } catch (err) {
      if (!(err instanceof GfsisError)) throw err;
      ctx.log("agendamento.checagem_idempotencia_falhou", { kind: err.kind });
=======
  // 2. Idempotência: já existe agendamento igual?
  try {
    const proximo = await consultarProximoAgendamento(cpf, ctx.budget, { timeoutMs: 3_000, retry: false });
    if (mesmoAgendamento(proximo, data, horario)) {
      ctx.log("agendamento.ja_existente");
      return success(
        msg("agendar.ja_agendado", { data: formatDataCurta(data), horario }),
        dadosConfirmacao({ idAgendamento: proximo?.id ?? null, data, horario, videoconferencia, emailMascarado: maskEmail(novo.email) }),
        "JA_AGENDADO",
      );
>>>>>>> fe46f5a85b6e103f07b1c294951285bc5aef8b62
    }
  } else if (await pedidoDeOutroCliente(numeroPedido, cpf, input.identificadorUnidade, ctx)) {
    ctx.log("agendamento.pedido_documento_divergente");
    return failure("PEDIDO_NAO_ENCONTRADO", msg("agendar.pedido_nao_encontrado"));
  }

  // 3. Completar dados do cliente.
  let cliente = mergeCliente(undefined, novo);
  if (camposFaltantes(cliente, true).some((c) => c !== "dataNascimento") || !cliente.telefone) {
    const existente = await consultarCliente(cpf, ctx.budget);
    if (existente.status === "encontrado") cliente = mergeCliente(fromGfsis(existente.cliente), novo);
  }
  ({ cliente } = await completarEndereco(cliente, ctx.budget));

  const faltantes = camposFaltantes(cliente, false); // data de nascimento não é exigida no agendamento
  if (faltantes.length > 0) {
    const code = faltantes.includes("nome") ? "NOME_OBRIGATORIO" : faltantes.includes("email") ? "EMAIL_OBRIGATORIO" : "ENDERECO_INCOMPLETO";
    const message = msg(
      code === "NOME_OBRIGATORIO"
        ? "agendar.nome_obrigatorio"
        : code === "EMAIL_OBRIGATORIO"
          ? "agendar.email_obrigatorio"
          : "agendar.endereco_incompleto",
    );
    return failure(code, message, { camposFaltantes: faltantes.join(",") }, {
      step: "agendar_dados_incompletos",
      errorCode: code,
      message: `Campos faltantes para agendar: ${faltantes.join(",")}`,
    });
  }

  // 4. Criar agendamento (sem retry), reservando tempo para verificação.
  const payload = payloadAgendamento(cliente, { data, horario, ponto, videoconferencia, observacao: input.observacao, contato: input.contato });
  const emailMascarado = maskEmail(cliente.email);
  const confirmar = (id: string | null = null) =>
    success(
      msg("agendar.confirmado"),
      dadosConfirmacao({ idAgendamento: id, data, horario, videoconferencia, emailMascarado }),
    );

  let r;
  try {
    const timeout = Math.max(1_000, ctx.budget.remaining() - VERIFICACAO_RESERVA_MS);
    r =
      numeroPedido !== null
        ? await criarAgendamentoTriagem({ ...payload, identificadorPedido: numeroPedido }, ctx.budget, timeout)
        : await criarAgendamento(payload, ctx.budget, timeout);
  } catch (err) {
    if (err instanceof GfsisError && err.kind !== "auth" && err.kind !== "budget") {
      return verificarAposFalha(err, ctx, cpf, data, horario, () => confirmar(), endpoint);
    }
    throw err;
  }

  switch (r.status) {
    case "criado":
      ctx.log("agendamento.criado", { id: r.agendamento.id });
      return confirmar(r.agendamento.id);
    case "indisponivel":
      // Reenvio do mesmo horário: a vaga pode estar ocupada pelo próprio cliente.
      if (numeroPedido !== null) {
        try {
          const proximo = await consultarProximoAgendamento(cpf, ctx.budget, { timeoutMs: 1_500, retry: false });
          if (mesmoAgendamento(proximo, data, horario)) return jaAgendado(proximo?.id ?? null);
        } catch (err) {
          if (!(err instanceof GfsisError)) throw err;
        }
      }
      return failure(
        "HORARIO_INDISPONIVEL",
        msg("agendar.horario_preenchido"),
        { reconsultar: true },
      );
<<<<<<< HEAD
    case "pedido_nao_enviado":
      return failure("PEDIDO_SEM_AR_UNICA", msg("agendar.pedido_sem_ar_unica"), {}, {
=======
    case "ponto_nao_encontrado":
      return failure("PONTO_NAO_ENCONTRADO", msg("agendar.erro"), {}, {
>>>>>>> fe46f5a85b6e103f07b1c294951285bc5aef8b62
        step: "criar_agendamento",
        gfsisEndpoint: endpoint,
        httpStatus: r.httpStatus,
        errorCode: "PEDIDO_SEM_AR_UNICA",
        message: r.mensagem,
        responseSnippet: r.text,
      });
    case "pedido_nao_encontrado":
      return failure("PEDIDO_NAO_ENCONTRADO", msg("agendar.pedido_nao_encontrado"));
    case "ponto_nao_encontrado":
      return failure("PONTO_NAO_ENCONTRADO", msg("agendar.erro"), {}, {
        step: "criar_agendamento",
        gfsisEndpoint: endpoint,
        httpStatus: 404,
        errorCode: "PONTO_NAO_ENCONTRADO",
        message: r.mensagem || `Ponto de atendimento ${ponto} não encontrado`,
        responseSnippet: r.text,
      });
    case "invalido": {
      const municipio = /munic/i.test(r.mensagem);
      return failure(
        municipio ? "ENDERECO_INVALIDO" : "GFSIS_ERRO_AGENDAMENTO",
        municipio
          ? msg("agendar.municipio_invalido")
          : msg("agendar.erro"),
        {},
        {
          step: "criar_agendamento",
          gfsisEndpoint: endpoint,
          httpStatus: r.httpStatus,
          errorCode: municipio ? "ENDERECO_INVALIDO" : `GFSIS_HTTP_${r.httpStatus}`,
          message: r.mensagem || `HTTP ${r.httpStatus}`,
          responseSnippet: r.text,
        },
      );
    }
  }
});
