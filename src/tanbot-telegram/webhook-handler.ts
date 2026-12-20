import type { Pool } from "pg";
import type { PoolClient } from "pg";
import { withTransaction } from "../access/db";
import type { TanbotTelegramStage2Config } from "./stage2-config";
import { parseTelegramWebhookUpdate, type ParsedTelegramWebhookUpdate } from "./update-parse";
import { consumeStartTokenForTelegramUser } from "./link-service";
import { findAccountByTelegramUserId, cancelActiveLinkAttempts, insertLinkAudit } from "./link-repository";
import { lockTanbotTelegramLkUser } from "../tanbot/link-advisory-locks";
import { buildMessengerLinkSuccessReply, buildMessengerPlainStartReply } from "../tanbot/link-bot-replies";
import type { TelegramDeliveryTransport, TelegramDeliveryResult } from "./delivery-transport";
import {
  claimTelegramUpdate,
  commitTelegramUpdateReply,
  markTelegramUpdateFailed,
} from "./webhook-inbox";
import { deliverTelegramWebhookReply } from "./webhook-reply-delivery";
import { buildHandoffCodeBotReply } from "../tanbot/handoff-code-bot-flow";
import { isTanbotHandoffCodePilotEnabled } from "../tanbot/handoff-code-pilot-config";
import {
  handleExternalRecipientStart,
  handleExternalRecipientTelegramContact,
} from "../tanbot/external-recipient/bot-flow";
import { isExternalMessengerStartToken } from "../tan-tracker/external-messenger/start-token";
import { invitationTokenFromText } from "../tan-tracker/external-messenger/direct-invitation";
import { handleAutomaticReceiptCallback, isAutomaticReceiptCallback } from "../tan-tracker/automatic-receipt-codes";
import { findPersonByMessenger } from "../tan-tracker/external-person/person-service";
import {
  handleExternalPersonTelegramContact,
  handleExternalPersonTelegramMessage,
  handleExternalPersonTelegramPhoto,
  handleExternalPersonTelegramDocument,
  handleExternalPersonTelegramVideo,
} from "../tanbot/external-person/telegram-bot-flow";
import { isExternalMessengerFeatureEnabled } from "../tan-tracker/external-messenger/config";
import { menuReplyKeyboard } from "../tanbot/native-create/keyboards";
import { isCatalogRequest } from "../tanbot/catalog";
import { loadCachedCatalogBotView } from "../tanbot/catalog-view-cache";
import { readCatalogBrowseInput, buildCatalogBrowseReply } from "../tanbot/catalog-browse";
import { isOrkAgentQuestionCallbackPayload, isOrkApprovalCallbackPayload } from "../ork/messenger/update-parse";
import { firstOrkMessengerDedup, handleOrkTelegramCallback, handleOrkTelegramPendingText } from "../ork/messenger/handlers";
import {
  handleOrkTelegramQuestionCallback,
  handleOrkTelegramQuestionPendingAttachment,
  handleOrkTelegramQuestionPendingText,
} from "../ork/messenger/question-handlers";
import { isAdminTaskCallbackPayload } from "../admin-tasks/messenger/update-parse";
import {
  firstAdminMessengerDedup,
  handleAdminTaskTelegramCallback,
} from "../admin-tasks/messenger/handlers";

export type WebhookReply = {
  chatId: bigint;
  text: string;
  replyMarkup?: Record<string, unknown>;
  answerCallbackQueryId?: string;
  copyOnlyCode?: string;
  replyExtra?: Record<string, unknown>;
} | null;

async function disconnectTelegramAccountOnClient(client: PoolClient, userId: string): Promise<void> {
  await lockTanbotTelegramLkUser(client, userId);
  await client.query(
    `UPDATE tanbot_telegram_accounts SET stopped_at = NOW(), notifications_enabled = FALSE WHERE user_id = $1::uuid`,
    [userId],
  );
  await cancelActiveLinkAttempts(client, userId);
  await insertLinkAudit(client, { userId, actorUserId: userId, action: "link_disconnect" });
}

async function processParsedUpdate(
  client: PoolClient,
  pool: Pool,
  config: TanbotTelegramStage2Config,
  parsed: ParsedTelegramWebhookUpdate,
  earlyCatalogCallbackId?: string,
): Promise<WebhookReply> {
  const catalogInput = (parsed.kind === "message" || parsed.kind === "callback")
    ? await readCatalogBrowseInput(client, "telegram", parsed.update.chatId, parsed.update.telegramUserId,
      parsed.kind === "message" ? parsed.update.text : null,
      parsed.kind === "callback" ? parsed.update.callbackData : null) : null;
  if (catalogInput) {
    const update = parsed.update;
    const claim = await claimTelegramUpdate(client, update.updateId);
    if (claim.kind === "ignore") return null;
    if (claim.kind === "resend") return claim.reply;
    try {
      const answerCallbackQueryId = parsed.kind === "callback" && parsed.update.callbackQueryId !== earlyCatalogCallbackId
        ? parsed.update.callbackQueryId : undefined;
      const catalog = buildCatalogBrowseReply("telegram", await loadCachedCatalogBotView(pool, client), catalogInput);
      const reply: WebhookReply = { chatId: update.chatId, text: catalog.text, replyMarkup: catalog.replyMarkup,
        answerCallbackQueryId, replyExtra: { ...catalog.replyExtra, ...(answerCallbackQueryId ? { answerCallbackQueryId } : {}) } };
      await commitTelegramUpdateReply(client, update.updateId, reply);
      return reply;
    } catch (error) {
      await markTelegramUpdateFailed(client, update.updateId);
      throw error;
    }
  }
  if (parsed.kind === "contact") {
    const update = parsed.update;
    const claim = await claimTelegramUpdate(client, update.updateId);
    if (claim.kind === "ignore") return null;
    if (claim.kind === "resend") return claim.reply;
    try {
      const account = await findAccountByTelegramUserId(client, update.telegramUserId);
      const person = account ? null : await findPersonByMessenger(client, "telegram", update.telegramUserId);
      const ownContact =
        !update.isForwarded &&
        update.contactUserId != null &&
        BigInt(update.contactUserId) === update.telegramUserId;
      let ext = ownContact
        ? ((await handleExternalRecipientTelegramContact(client, {
            telegramChatId: update.chatId,
            telegramUserId: update.telegramUserId,
            contactUserId: update.contactUserId,
            phoneRaw: update.phoneNumber,
            isForwarded: update.isForwarded,
          })) ?? null)
        : null;
      if (!ext && (account || person)) {
        const adapters = await import("../tanbot/native-create/adapters");
        const native = await adapters.tryNativeCreateTelegramContact(client, {
          chatId: update.chatId,
          telegramUserId: update.telegramUserId,
          phoneRaw: update.phoneNumber,
          contactFirstName: update.contactFirstName,
          contactLastName: update.contactLastName,
          vcard: update.vcard,
          isForwarded: update.isForwarded,
        });
        if (native) {
          const reply: WebhookReply = {
            chatId: update.chatId,
            text: native.text,
            replyMarkup: native.replyMarkup,
            replyExtra: adapters.nativeTelegramReplyExtra(native, {
              messengerChatId: update.chatId.toString(),
              messengerUserId: update.telegramUserId.toString(),
              actor: account ? "staff" : "external",
              channel: "telegram",
            }),
          };
          await commitTelegramUpdateReply(client, update.updateId, reply);
          return reply;
        }
      }
      if (!ext && (account || person)) {
        const adapters = await import("../tanbot/native-create/adapters");
        const menu = await adapters.tryNativeCreateTelegramMessage(client, {
          chatId: update.chatId, telegramUserId: update.telegramUserId, text: "/start",
        });
        const reply: WebhookReply = {
          chatId: update.chatId, text: menu!.text, replyMarkup: menu!.replyMarkup,
          replyExtra: adapters.nativeTelegramReplyExtra(menu!, {
            messengerChatId: update.chatId.toString(), messengerUserId: update.telegramUserId.toString(),
            channel: "telegram", actor: account ? "staff" : "external",
          }),
        };
        await commitTelegramUpdateReply(client, update.updateId, reply);
        return reply;
      }
      if (!ext && isExternalMessengerFeatureEnabled()) {
        ext = await handleExternalPersonTelegramContact(client, {
          chatId: update.chatId,
          telegramUserId: update.telegramUserId,
          phoneRaw: update.phoneNumber,
          firstName: update.contactFirstName,
          contactUserId: update.contactUserId,
          isForwarded: update.isForwarded,
        });
      }
      const reply: WebhookReply = ext
        ? {
            chatId: update.chatId,
            text: ext.text,
            copyOnlyCode: ext.copyOnlyCode,
            replyMarkup: ext.requestContact
              ? {
                  keyboard: [[{ text: "Отправить мой номер", request_contact: true }]],
                  one_time_keyboard: true,
                  resize_keyboard: true,
                }
              : ext.clearContactKeyboard
                ? menuReplyKeyboard()
                : "replyMarkup" in ext && ext.replyMarkup
                  ? (ext.replyMarkup as Record<string, unknown>)
                  : account || person ? menuReplyKeyboard() : undefined,
          }
        : {
            chatId: update.chatId,
            text: account || person
              ? "Вы уже подключены. Чтобы добавить получателя, выберите «Оформить передачу»."
              : "Контакт не принят. Подтвердите свой номер телефона кнопкой ниже.",
            replyMarkup: account || person ? menuReplyKeyboard()
              : (await import("../tanbot/native-create/keyboards")).telegramContactWithMenuKeyboard(),
          };
      await commitTelegramUpdateReply(client, update.updateId, reply);
      return reply;
    } catch (err) {
      await markTelegramUpdateFailed(client, update.updateId);
      throw err;
    }
  }

  if (parsed.kind === "photo" || parsed.kind === "document" || parsed.kind === "video") {
    const update = parsed.update;
    const claim = await claimTelegramUpdate(client, update.updateId);
    if (claim.kind === "ignore") return null;
    if (claim.kind === "resend") return claim.reply;
    try {
      const linkedStaff = await findAccountByTelegramUserId(client, update.telegramUserId);
      if (linkedStaff) {
        const nameRow = await pool.query<{ full_name: string }>("SELECT full_name FROM users WHERE id=$1::uuid", [
          linkedStaff.user_id,
        ]);
        const fileId = parsed.update.fileId;
        const fileName = parsed.update.fileName ?? "file";
        const kind = parsed.kind === "photo" ? "image" : parsed.kind === "video" ? "video" : "file";
        const aqReply = await handleOrkTelegramQuestionPendingAttachment(pool, {
          telegramUserId: update.telegramUserId.toString(),
          lkUserId: linkedStaff.user_id,
          lkUserName: nameRow.rows[0]?.full_name ?? "",
          fileId,
          fileName,
          kind,
          ownText: parsed.update.caption ?? undefined,
        });
        if (aqReply) {
          const reply: WebhookReply = { chatId: update.chatId, text: aqReply };
          await commitTelegramUpdateReply(client, update.updateId, reply);
          return reply;
        }
      }
      let ext: Awaited<ReturnType<typeof handleExternalPersonTelegramPhoto>> = null;
      if (isExternalMessengerFeatureEnabled()) {
        if (parsed.kind === "photo") {
          ext = await handleExternalPersonTelegramPhoto(client, {
            chatId: update.chatId,
            telegramUserId: update.telegramUserId,
            fileId: update.fileId,
            fileName: update.fileName,
          });
        } else if (parsed.kind === "video") {
          const vid = parsed.update;
          ext = await handleExternalPersonTelegramVideo(client, {
            chatId: vid.chatId,
            telegramUserId: vid.telegramUserId,
            fileId: vid.fileId,
            fileName: vid.fileName,
            mimeType: vid.mimeType,
          });
        } else {
          const doc = parsed.update;
          ext = await handleExternalPersonTelegramDocument(client, {
            chatId: doc.chatId,
            telegramUserId: doc.telegramUserId,
            fileId: doc.fileId,
            fileName: doc.fileName,
            mimeType: doc.mimeType,
          });
        }
      }
      let reply: WebhookReply = null;
      if (ext) {
        const account = await findAccountByTelegramUserId(client, update.telegramUserId);
        const { nativeTelegramReplyExtra } = await import("../tanbot/native-create/adapters");
        reply = {
          chatId: update.chatId,
          text: ext.text,
          replyMarkup: ext.replyMarkup,
          replyExtra: nativeTelegramReplyExtra(
            { text: ext.text, replyMarkup: ext.replyMarkup },
            {
              messengerChatId: update.chatId.toString(),
              messengerUserId: update.telegramUserId.toString(),
              actor: account ? "staff" : "external",
              channel: "telegram",
            },
          ),
        };
      }
      if (reply) await commitTelegramUpdateReply(client, update.updateId, reply);
      return reply;
    } catch (err) {
      await markTelegramUpdateFailed(client, update.updateId);
      throw err;
    }
  }

  if (parsed.kind === "callback") {
    const update = parsed.update;
    const claim = await claimTelegramUpdate(client, update.updateId);
    if (claim.kind === "ignore") return null;
    if (claim.kind === "resend") return claim.reply;
    try {
      let reply: WebhookReply = null;
      const { isNativeCreateCallback, tryNativeCreateTelegramCallback } = await import(
        "../tanbot/native-create/adapters"
      );
      if (isAutomaticReceiptCallback(update.callbackData)) {
        const result=await handleAutomaticReceiptCallback(client,{payload:update.callbackData,channel:"telegram",
          userId:update.telegramUserId,chatId:update.chatId});
        reply={chatId:update.chatId,text:result.text};
      } else if (isOrkApprovalCallbackPayload(update.callbackData)) {
        const account = await findAccountByTelegramUserId(client, update.telegramUserId);
        if (account && (await firstOrkMessengerDedup(pool, `tg:${update.updateId}`))) {
          const ork = await handleOrkTelegramCallback(pool, {
            telegramUserId: update.telegramUserId.toString(),
            payload: update.callbackData!,
            lkUserId: account.user_id,
          });
          if (ork) {
            reply = {
              chatId: update.chatId,
              text: ork.text,
              replyMarkup: ork.replyMarkup,
              answerCallbackQueryId: update.callbackQueryId,
            };
          }
        }
      } else if (isOrkAgentQuestionCallbackPayload(update.callbackData)) {
        const account = await findAccountByTelegramUserId(client, update.telegramUserId);
        if (account && (await firstOrkMessengerDedup(pool, `tg:q:${update.updateId}`))) {
          const nameRow = await pool.query<{ full_name: string }>("SELECT full_name FROM users WHERE id=$1::uuid", [
            account.user_id,
          ]);
          const orkQ = await handleOrkTelegramQuestionCallback(pool, {
            telegramUserId: update.telegramUserId.toString(),
            payload: update.callbackData!,
            lkUserId: account.user_id,
            lkUserName: nameRow.rows[0]?.full_name ?? "",
          });
          if (orkQ) {
            reply = {
              chatId: update.chatId,
              text: orkQ.text,
              answerCallbackQueryId: update.callbackQueryId,
            };
          }
        }
      } else if (isAdminTaskCallbackPayload(update.callbackData)) {
        const account = await findAccountByTelegramUserId(client, update.telegramUserId);
        if (account && (await firstAdminMessengerDedup(pool, `adm:tg:${update.updateId}`))) {
          const adm = await handleAdminTaskTelegramCallback(pool, {
            payload: update.callbackData!,
            lkUserId: account.user_id,
          });
          if (adm) {
            reply = {
              chatId: update.chatId,
              text: adm.text,
              answerCallbackQueryId: update.callbackQueryId,
            };
          }
        }
      } else if (isNativeCreateCallback(update.callbackData)) {
        const native = await tryNativeCreateTelegramCallback(client, {
          chatId: update.chatId,
          telegramUserId: update.telegramUserId,
          data: update.callbackData,
          privateDialogOk: true,
        });
        if (native) {
          const { nativeTelegramReplyExtra } = await import("../tanbot/native-create/adapters");
          const account = await findAccountByTelegramUserId(client, update.telegramUserId);
          reply = {
            chatId: update.chatId,
            text: native.text,
            replyMarkup: native.replyMarkup,
            answerCallbackQueryId: update.callbackQueryId,
            replyExtra: nativeTelegramReplyExtra(
              native,
              {
                messengerChatId: update.chatId.toString(),
                messengerUserId: update.telegramUserId.toString(),
                actor: account ? "staff" : "external",
                channel: "telegram",
              },
              update.callbackQueryId,
            ),
          };
        }
      }
      if (!reply && isTanbotHandoffCodePilotEnabled()) {
        const handoff = await buildHandoffCodeBotReply(client, "telegram", {
          externalUserId: update.telegramUserId,
          callbackPayload: update.callbackData,
        });
        if (handoff.text) {
          reply = {
            chatId: update.chatId,
            text: handoff.text,
            copyOnlyCode: handoff.copyOnlyCode,
            replyMarkup: handoff.telegramInlineKeyboard
              ? { inline_keyboard: handoff.telegramInlineKeyboard }
              : undefined,
            answerCallbackQueryId: update.callbackQueryId,
          };
        }
      }
      if (!reply) {
        reply = { chatId: update.chatId, text: "Действие недоступно.", answerCallbackQueryId: update.callbackQueryId };
      }
      await commitTelegramUpdateReply(client, update.updateId, reply);
      return reply;
    } catch (err) {
      await markTelegramUpdateFailed(client, update.updateId);
      throw err;
    }
  }

  const update = parsed.update;
  const claim = await claimTelegramUpdate(client, update.updateId);
  if (claim.kind === "ignore") return null;
  if (claim.kind === "resend") return claim.reply;

  let reply: WebhookReply = null;
  const command = update.text.split(/\s+/)[0]?.toLowerCase() ?? "";
  const invitation = invitationTokenFromText(update.text);
  const recipientToken = update.startPayload && isExternalMessengerStartToken(update.startPayload)
    ? update.startPayload : invitation.kind === "token" ? invitation.token : null;

  try {
    if (command === "/stop") {
      const { handleStaffOrExternalMessengerStop } = await import("../tanbot/messenger-stop-handler");
      const stopText = await handleStaffOrExternalMessengerStop(client, {
        channel: "telegram",
        messengerUserId: update.telegramUserId,
      });
      reply = {
        chatId: update.chatId,
        text: stopText,
      };
    } else if (command === "/status") {
      const account = await findAccountByTelegramUserId(client, update.telegramUserId);
      const { menuReplyKeyboard } = await import("../tanbot/native-create/keyboards");
      reply = account
        ? {
            chatId: update.chatId,
            text: account.notifications_enabled
              ? "Telegram подключён. Уведомления о передачах Тан-трекера включены.\nМожно создать передачу кнопкой ниже."
              : "Telegram подключён. Уведомления о передачах выключены — включите в профиле.\nМожно создать передачу кнопкой ниже.",
            replyMarkup: menuReplyKeyboard(),
          }
        : {
            chatId: update.chatId,
            text: "Telegram не подключён к личному кабинету. Подключение выполняется в разделе «Мой профиль».",
          };
    } else if (invitation.kind === "invalid") {
      reply = { chatId: update.chatId, text: "Не удалось определить приглашение. Перешлите одно полное сообщение со ссылкой для одной передачи." };
    } else if (recipientToken) {
      const ext = await handleExternalRecipientStart(client, {
        channel: "telegram",
        startPayload: recipientToken,
        chatId: update.chatId,
        messengerUserId: update.telegramUserId,
      });
      reply = ext
        ? {
            chatId: update.chatId,
            text: ext.text,
            replyMarkup: ext.requestContact
              ? {
                  keyboard: [[{ text: "Отправить мой номер", request_contact: true }]],
                  one_time_keyboard: true,
                  resize_keyboard: true,
                }
              : undefined,
          }
        : { chatId: update.chatId, text: "Приглашение недоступно." };
    } else if (
      (await import("../tanbot/native-create/main-menu")).parseNativeBotSlashCommand(update.text) === "start" &&
      !update.startPayload
    ) {
      const lkUrl = `${config.appOrigin}/profile`;
      if (isExternalMessengerFeatureEnabled()) {
        const { tryNativeCreateTelegramMessage } = await import("../tanbot/native-create/adapters");
        const native = await tryNativeCreateTelegramMessage(client, {
          chatId: update.chatId,
          telegramUserId: update.telegramUserId,
          text: "/start",
          privateDialogOk: true,
        });
        if (native) {
          const { nativeTelegramReplyExtra } = await import("../tanbot/native-create/adapters");
          const linkedStaff = await findAccountByTelegramUserId(client, update.telegramUserId);
          reply = {
            chatId: update.chatId,
            text: native.text,
            replyMarkup: native.requestContact
              ? (await import("../tanbot/native-create/keyboards")).telegramContactWithMenuKeyboard()
              : native.replyMarkup,
            replyExtra: nativeTelegramReplyExtra(native, {
              messengerChatId: update.chatId.toString(),
              messengerUserId: update.telegramUserId.toString(),
              actor: linkedStaff ? "staff" : "external",
              channel: "telegram",
            }),
          };
        }
      }
      if (!reply) {
        const account = await findAccountByTelegramUserId(client, update.telegramUserId);
        const { menuReplyKeyboard } = await import("../tanbot/native-create/keyboards");
        reply = {
          chatId: update.chatId,
          text: buildMessengerPlainStartReply({
            channelLabel: "Telegram",
            linked: !!account,
            notificationsEnabled: account?.notifications_enabled ?? false,
            profileUrl: lkUrl,
          }),
          ...(account ? { replyMarkup: menuReplyKeyboard() } : {}),
        };
      }
    } else if (update.startPayload) {
        const outcome = await consumeStartTokenForTelegramUser(
          pool,
          config,
          {
            startToken: update.startPayload,
            telegramUserId: update.telegramUserId,
            telegramChatId: update.chatId,
            telegramUsername: update.username,
            telegramFirstName: update.firstName,
          },
          client,
        );
        if (outcome === "conflict") {
          reply = {
            chatId: update.chatId,
            text: "Этот Telegram уже связан с другим аккаунтом. Обратитесь к администратору.",
          };
        } else if (outcome === "invalid") {
          reply = {
            chatId: update.chatId,
            text: "Ссылка недействительна или истекла. Запросите новую в личном кабинете.",
          };
        } else {
          const account = await findAccountByTelegramUserId(client, update.telegramUserId);
          if (!account) throw new Error("LINKED_TELEGRAM_ACCOUNT_NOT_FOUND");
          reply = {
            chatId: update.chatId,
            text: buildMessengerLinkSuccessReply({
              channelLabel: "Telegram",
              notificationsEnabled: account.notifications_enabled,
              phoneE164: account.phone_e164,
            }),
          };
        }
    } else if (isTanbotHandoffCodePilotEnabled() && (command === "/code" || command.startsWith("/code@"))) {
      const handoff = await buildHandoffCodeBotReply(client, "telegram", {
        externalUserId: update.telegramUserId,
        commandText: update.text,
      });
      if (handoff.text) {
        reply = {
          chatId: update.chatId,
          text: handoff.text,
          copyOnlyCode: handoff.copyOnlyCode,
          replyMarkup: handoff.telegramInlineKeyboard
            ? { inline_keyboard: handoff.telegramInlineKeyboard }
            : undefined,
        };
      }
    } else if (isExternalMessengerFeatureEnabled()) {
      const linkedStaff = await findAccountByTelegramUserId(client, update.telegramUserId);
      if (linkedStaff) {
        const pending = await handleOrkTelegramPendingText(pool, {
          telegramUserId: update.telegramUserId.toString(),
          text: update.text,
          lkUserId: linkedStaff.user_id,
        });
        if (pending) {
          reply = { chatId: update.chatId, text: pending };
        }
        if (!reply) {
          const nameRow = await pool.query<{ full_name: string }>("SELECT full_name FROM users WHERE id=$1::uuid", [
            linkedStaff.user_id,
          ]);
          const qPending = await handleOrkTelegramQuestionPendingText(pool, {
            telegramUserId: update.telegramUserId.toString(),
            text: update.text,
            lkUserId: linkedStaff.user_id,
            lkUserName: nameRow.rows[0]?.full_name ?? "",
          });
          if (qPending) reply = { chatId: update.chatId, text: qPending };
        }
      }
      if (!reply && linkedStaff) {
        const { tryNativeCreateTelegramMessage } = await import("../tanbot/native-create/adapters");
        const native = await tryNativeCreateTelegramMessage(client, {
          chatId: update.chatId,
          telegramUserId: update.telegramUserId,
          text: update.text,
          privateDialogOk: true,
        });
        if (native) {
          const { nativeTelegramReplyExtra } = await import("../tanbot/native-create/adapters");
          reply = {
            chatId: update.chatId,
            text: native.text,
            replyMarkup: native.requestContact
              ? (await import("../tanbot/native-create/keyboards")).telegramContactWithMenuKeyboard()
              : native.replyMarkup,
            replyExtra: nativeTelegramReplyExtra(native, {
              messengerChatId: update.chatId.toString(),
              messengerUserId: update.telegramUserId.toString(),
              actor: "staff",
              channel: "telegram",
            }),
          };
        }
      }
      const ext = !reply
        ? await handleExternalPersonTelegramMessage(client, {
        chatId: update.chatId,
        telegramUserId: update.telegramUserId,
        text: update.text,
        firstName: update.firstName,
          })
        : null;
      if (ext) {
        reply = {
          chatId: update.chatId,
          text: ext.text,
          replyMarkup: ext.requestContact
            ? (await import("../tanbot/native-create/keyboards")).telegramContactWithMenuKeyboard()
            : ext.replyMarkup,
        };
      }
    }
    if (!reply) {
      const adapters = await import("../tanbot/native-create/adapters");
      const menu = await adapters.tryNativeCreateTelegramMessage(client, {
        chatId: update.chatId, telegramUserId: update.telegramUserId, text: "Меню",
      });
      reply = {
        chatId: update.chatId,
        text: menu!.text,
        replyMarkup: menu!.replyMarkup,
      };
    }
    await commitTelegramUpdateReply(client, update.updateId, reply);
    return reply;
  } catch (err) {
    await markTelegramUpdateFailed(client, update.updateId);
    throw err;
  }
}

export async function handleTanbotTelegramUpdate(
  pool: Pool,
  config: TanbotTelegramStage2Config,
  raw: unknown,
  earlyCatalogCallbackId?: string,
): Promise<{ reply: WebhookReply; updateId: number | null }> {
  const parsed = parseTelegramWebhookUpdate(raw);
  if (!parsed.ok) {
    return { reply: null, updateId: null };
  }
  const reply = await withTransaction((client) =>
    processParsedUpdate(client, pool, config, parsed.parsed, earlyCatalogCallbackId));
  // A retry may load a reply persisted before this release with a late acknowledgement.
  const deliveryReply = reply && earlyCatalogCallbackId && reply.answerCallbackQueryId === earlyCatalogCallbackId
    ? { ...reply, answerCallbackQueryId: undefined } : reply;
  return { reply: deliveryReply, updateId: parsed.parsed.update.updateId };
}

/** Start after webhook authentication but before any DB work. A UX-only
 * acknowledgement must never gate catalog loading or persisted reply delivery. */
export function startTelegramCatalogAcknowledgement(
  config: TanbotTelegramStage2Config, transport: TelegramDeliveryTransport | null, raw: unknown,
): { callbackId: string; pending: Promise<void> } | null {
  if (!config.deliveryEnabled || !transport) return null;
  const parsed = parseTelegramWebhookUpdate(raw);
  if (!parsed.ok || parsed.parsed.kind !== "callback") return null;
  const { callbackQueryId, callbackData } = parsed.parsed.update;
  if (!callbackQueryId.trim() || callbackQueryId.length > 512 || !isCatalogRequest(null, callbackData)) return null;
  const pending = (async () => {
    try {
      await transport({
        method: "answerCallbackQuery", token: config.botToken,
        body: { callback_query_id: callbackQueryId },
        timeoutMs: Math.min(config.requestTimeoutMs, 1200), maxResponseBytes: config.maxResponseBytes,
      });
    } catch {
      // The reply still goes through the usual persisted delivery path.
    }
  })();
  return { callbackId: callbackQueryId, pending };
}

export async function maybeSendWebhookReply(
  pool: Pool,
  config: TanbotTelegramStage2Config,
  transport: TelegramDeliveryTransport | null,
  updateId: number | null,
  reply: WebhookReply,
): Promise<TelegramDeliveryResult | null> {
  if (!reply || !transport || !config.deliveryEnabled || updateId == null) return null;
  return deliverTelegramWebhookReply(pool, config, transport, updateId, reply);
}
