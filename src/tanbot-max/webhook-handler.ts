import type { Pool, PoolClient } from "pg";
import { withTransaction } from "../access/db";
import type { TanbotMaxStage2Config } from "./stage2-config";
import { parseMaxWebhookUpdate } from "./update-parse";
import { consumeStartTokenForMaxUser } from "./link-service";
import {
  findAccountByMaxUserId,
  cancelActiveLinkAttempts,
  insertLinkAudit,
} from "./link-repository";
import { lockTanbotMaxLkUser } from "../tanbot/link-advisory-locks";
import { buildMessengerLinkSuccessReply, buildMessengerPlainStartReply } from "../tanbot/link-bot-replies";
import type { MaxDeliveryTransport, MaxDeliveryResult, MaxInlineButton } from "./delivery-transport";
import { buildHandoffCodeBotReply } from "../tanbot/handoff-code-bot-flow";
import { isTanbotHandoffCodePilotEnabled } from "../tanbot/handoff-code-pilot-config";
import { handleExternalRecipientMaxContact, handleExternalRecipientStart } from "../tanbot/external-recipient/bot-flow";
import type { MaxContactAttachmentPayload } from "../tanbot/external-recipient/max-contact-verify";
import { isExternalMessengerStartToken } from "../tan-tracker/external-messenger/start-token";
import { invitationTokenFromText } from "../tan-tracker/external-messenger/direct-invitation";
import { handleAutomaticReceiptCallback, isAutomaticReceiptCallback } from "../tan-tracker/automatic-receipt-codes";
import { isExternalMessengerFeatureEnabled } from "../tan-tracker/external-messenger/config";
import {
  handleExternalPersonMaxContact,
  handleExternalPersonMaxMessage,
  handleExternalPersonMaxPhoto,
} from "../tanbot/external-person/max-bot-flow";
import { findPersonByMessenger } from "../tan-tracker/external-person/person-service";
import { extractPhoneFromVcf, verifyMaxContactVcfHash } from "../tanbot/external-recipient/max-contact-verify";
import { loadTanbotMaxStage2Config } from "./stage2-config";
import {
  claimMaxUpdate,
  commitMaxUpdateReply,
  markMaxUpdateFailed,
} from "./webhook-inbox";
import { deliverMaxWebhookReply } from "./webhook-reply-delivery";
import { isCatalogRequest } from "../tanbot/catalog";
import { loadCachedCatalogBotView } from "../tanbot/catalog-view-cache";
import { readCatalogBrowseInput, buildCatalogBrowseReply } from "../tanbot/catalog-browse";
import { isOrkApprovalCallbackPayload } from "../ork/messenger/update-parse";
import { firstOrkMessengerDedup, handleOrkMaxCallback, handleOrkMaxPendingText } from "../ork/messenger/handlers";
import {
  handleOrkMaxQuestionCallback,
  handleOrkMaxQuestionPendingAttachment,
  handleOrkMaxQuestionPendingText,
} from "../ork/messenger/question-handlers";
import { isOrkAgentQuestionCallbackPayload } from "../ork/messenger/update-parse";
import { isAdminTaskCallbackPayload } from "../admin-tasks/messenger/update-parse";
import {
  firstAdminMessengerDedup,
  handleAdminTaskMaxCallback,
} from "../admin-tasks/messenger/handlers";
import { resolveTanbotMaxMessageApi } from "../ork/messenger/tanbot-message-api";
import { loadOrkConfig } from "../ork/config";

export type WebhookReply = {
  userId: bigint;
  chatId: bigint;
  text: string;
  inlineButtons?: MaxInlineButton[][];
  copyOnlyCode?: string;
  replyExtra?: Record<string, unknown>;
} | null;

async function disconnectMaxAccountOnClient(client: PoolClient, userId: string): Promise<void> {
  await lockTanbotMaxLkUser(client, userId);
  await client.query(
    `UPDATE tanbot_max_accounts SET stopped_at = NOW(), notifications_enabled = FALSE WHERE user_id = $1::uuid`,
    [userId],
  );
  await cancelActiveLinkAttempts(client, userId);
  await insertLinkAudit(client, { userId, actorUserId: userId, action: "link_disconnect" });
}

async function processUpdateInTransaction(
  client: PoolClient,
  pool: Pool,
  config: TanbotMaxStage2Config,
  update: Record<string, unknown> & {
    dedupKey: string;
    updateType: string;
    maxUserId: bigint;
    chatId: bigint;
  },
): Promise<WebhookReply> {
  const commandText = (update.commandText as string | null) ?? null;
  // Same expiring bearer token as the deep link; only accept the fallback in a dialog.
  const manualStart = update.updateType === "message_created" && update.recipientChatType === "dialog"
    ? commandText?.match(/^\/start\s+([A-Za-z0-9_-]{1,128})$/i)?.[1] ?? null : null;
  const startPayload = (update.startPayload as string | null) ?? manualStart;
  const invitation = invitationTokenFromText(commandText ?? "");
  const recipientToken = startPayload && isExternalMessengerStartToken(startPayload)
    ? startPayload : invitation.kind === "token" ? invitation.token : null;
  const callbackPayload = (update.callbackPayload as string | null) ?? null;
  const username = (update.username as string | null) ?? null;
  const firstName = (update.firstName as string | null) ?? null;
  const contact = update.contact as MaxContactAttachmentPayload | undefined;
  const unsignedVcfInfo =
    "unsignedVcfInfo" in update && typeof update.unsignedVcfInfo === "string"
      ? update.unsignedVcfInfo
      : undefined;
  const isForwarded = Boolean(update.isForwarded);
  const recipientChatType =
    "recipientChatType" in update && typeof update.recipientChatType === "string"
      ? update.recipientChatType
      : null;
  const claim = await claimMaxUpdate(client, update.dedupKey);
  if (claim.kind === "ignore") {
    return null;
  }
  if (claim.kind === "resend") {
    return claim.reply;
  }

  let reply: WebhookReply = null;
  const lkUrl = `${config.appOrigin}/profile`;

  try {
    const catalogInput = recipientChatType === "dialog"
      ? await readCatalogBrowseInput(client, "max", update.chatId, update.maxUserId, commandText, callbackPayload) : null;
    if (catalogInput || isCatalogRequest(commandText, callbackPayload)) {
      // MAX dialog IDs differ from user IDs; never treat a group as a dialog.
      if (recipientChatType !== "dialog") {
        reply = { userId: update.maxUserId, chatId: update.chatId,
          text: "Каталог доступен в личном диалоге с ботом." };
      } else {
        const catalog = buildCatalogBrowseReply("max", await loadCachedCatalogBotView(pool, client), catalogInput!);
        reply = { userId: update.maxUserId, chatId: update.chatId, ...catalog };
      }
      await commitMaxUpdateReply(client, update.dedupKey, reply);
      return reply;
    }
    if (recipientChatType === "dialog" && update.updateType === "message_callback" && callbackPayload) {
      const account = await findAccountByMaxUserId(client, update.maxUserId);
      if (account) {
        const api = resolveTanbotMaxMessageApi(config.botToken, loadOrkConfig().messengerDeliveryEnabled);
        if (isOrkApprovalCallbackPayload(callbackPayload)) {
          if (api && (await firstOrkMessengerDedup(pool, `max:${update.dedupKey}`))) {
            await handleOrkMaxCallback(pool, api, {
              maxUserId: update.maxUserId,
              callbackId: String(update.callbackId ?? `${update.maxUserId}:${update.dedupKey}`),
              payload: callbackPayload,
              lkUserId: account.user_id,
            });
          }
          await commitMaxUpdateReply(client, update.dedupKey, null);
          return null;
        }
        if (isOrkAgentQuestionCallbackPayload(callbackPayload)) {
          if (api && (await firstOrkMessengerDedup(pool, `max:q:${update.dedupKey}`))) {
            const nameRow = await pool.query<{ full_name: string }>("SELECT full_name FROM users WHERE id=$1::uuid", [
              account.user_id,
            ]);
            await handleOrkMaxQuestionCallback(pool, api, {
              maxUserId: update.maxUserId,
              callbackId: String(update.callbackId ?? `${update.maxUserId}:${update.dedupKey}`),
              payload: callbackPayload,
              lkUserId: account.user_id,
              lkUserName: nameRow.rows[0]?.full_name ?? "",
            });
          }
          await commitMaxUpdateReply(client, update.dedupKey, null);
          return null;
        }
        if (isAdminTaskCallbackPayload(callbackPayload)) {
          if (api && (await firstAdminMessengerDedup(pool, `adm:max:${update.dedupKey}`))) {
            await handleAdminTaskMaxCallback(pool, api, {
              callbackId: String(update.callbackId ?? `${update.maxUserId}:${update.dedupKey}`),
              payload: callbackPayload,
              lkUserId: account.user_id,
            });
          }
          await commitMaxUpdateReply(client, update.dedupKey, null);
          return null;
        }
      }
    }
    if (unsignedVcfInfo !== undefined) {
      const { tryNativeCreateMaxRecipientContact } = await import("../tanbot/native-create/adapters");
      const native = await tryNativeCreateMaxRecipientContact(client, {
        chatId: update.chatId,
        maxUserId: update.maxUserId,
        vcfInfo: unsignedVcfInfo,
        isForwarded,
        recipientChatType,
      });
      if (native) {
        reply = {
          userId: update.maxUserId,
          chatId: update.chatId,
          text: native.text,
          inlineButtons: native.inlineButtons,
        };
      }
    }
    if (!reply && contact) {
      const linkedStaff = await findAccountByMaxUserId(client, update.maxUserId);
      const person = linkedStaff ? null : await findPersonByMessenger(client, "max", update.maxUserId);
      const canNativeRecipient = (linkedStaff || person) && recipientChatType === "dialog" && !isForwarded;
      const ownMaxContact =
        !isForwarded && contact.contactUserId === Number(update.maxUserId);
      let ext: Awaited<ReturnType<typeof handleExternalRecipientMaxContact>> | null = null;
      // Unregistered recipients get an explicit MST rejection for foreign/forwarded
      // contacts, rather than falling through to profile registration.
      if (ownMaxContact || !canNativeRecipient) {
        ext =
          (await handleExternalRecipientMaxContact(client, {
            maxChatId: update.chatId,
            maxUserId: update.maxUserId,
            contact,
            isForwarded,
          })) ?? null;
      }
      if (ext) {
        reply = {
          userId: update.maxUserId,
          chatId: update.chatId,
          text: ext.text,
          copyOnlyCode: ext.copyOnlyCode,
          inlineButtons: ext.clearContactKeyboard ? undefined : ext.requestContact ? [[{ text: "Отправить мой номер", type: "request_contact" }]] : undefined,
        };
      } else if (canNativeRecipient) {
        const { tryNativeCreateMaxRecipientContact } = await import("../tanbot/native-create/adapters");
        const native = await tryNativeCreateMaxRecipientContact(client, {
          chatId: update.chatId,
          maxUserId: update.maxUserId,
          vcfInfo: contact.vcfInfo,
          isForwarded,
          recipientChatType,
        });
        if (native) {
          reply = {
            userId: update.maxUserId,
            chatId: update.chatId,
            text: native.text,
            inlineButtons: native.inlineButtons,
          };
        }
      }
      // Already-verified identities keep their context. Do not fall through from
      // the draft's messenger lock into registration's LK-user-first lock order.
      if (!reply && !ext && (linkedStaff || person) && recipientChatType === "dialog" && !isForwarded) {
        const { tryNativeCreateMaxMessage } = await import("../tanbot/native-create/adapters");
        const menu = await tryNativeCreateMaxMessage(client, {
          chatId: update.chatId, maxUserId: update.maxUserId, text: "/start", recipientChatType,
        });
        if (menu) reply = {
          userId: update.maxUserId, chatId: update.chatId, text: menu.text, inlineButtons: menu.inlineButtons,
        };
      }
      if (!reply && !ext && isExternalMessengerFeatureEnabled()) {
        const maxCfg = loadTanbotMaxStage2Config();
        const token = maxCfg.ok ? maxCfg.config.botToken : "";
        const phoneDigits = extractPhoneFromVcf(contact.vcfInfo);
        // Normalize 7/8/10-digit provider numbers in the shared identity service.
        const phoneRaw = phoneDigits ?? "";
        if (
          token &&
          recipientChatType === "dialog" &&
          phoneRaw &&
          verifyMaxContactVcfHash(token, contact.vcfInfo, contact.contactHash) &&
          contact.contactUserId === Number(update.maxUserId)
        ) {
          ext = await handleExternalPersonMaxContact(client, {
            chatId: update.chatId,
            maxUserId: update.maxUserId,
            phoneRaw,
            firstName,
            contactUserId: contact.contactUserId,
            isForwarded,
          });
        }
      }
      if (!reply) {
        reply = ext
          ? {
              userId: update.maxUserId,
              chatId: update.chatId,
              text: ext.text,
              copyOnlyCode: ext.copyOnlyCode,
              inlineButtons: ext.requestContact
                ? [[{ type: "request_contact", text: "Отправить мой номер" }]]
                : "inlineButtons" in ext
                  ? (ext.inlineButtons as import("./delivery-transport").MaxInlineButton[][] | undefined)
                  : undefined,
            }
          : { userId: update.maxUserId, chatId: update.chatId, text: "Контакт не принят." };
      }
    } else if (update.updateType === "bot_stopped" || commandText?.split(/\s+/)[0]?.toLowerCase() === "/stop") {
      const { handleStaffOrExternalMessengerStop } = await import("../tanbot/messenger-stop-handler");
      const stopText = await handleStaffOrExternalMessengerStop(client, {
        channel: "max",
        messengerUserId: update.maxUserId,
      });
      // Do not queue an undeliverable system-stop reply for the next bot start.
      if (update.updateType === "bot_stopped") {
        await commitMaxUpdateReply(client, update.dedupKey, null);
        return null;
      }
      reply = {
        userId: update.maxUserId,
        chatId: update.chatId,
        text: stopText,
      };
    } else if (commandText?.split(/\s+/)[0]?.toLowerCase() === "/status") {
      const account = await findAccountByMaxUserId(client, update.maxUserId);
      const { buildMainMenuInline } = await import("../tanbot/native-create/keyboards");
      const menu = buildMainMenuInline("max");
      reply = account
        ? {
            userId: update.maxUserId,
            chatId: update.chatId,
            text: account.notifications_enabled
              ? "MAX подключён. Уведомления о передачах Тан-трекера включены.\nМожно создать передачу кнопкой ниже."
              : "MAX подключён. Уведомления о передачах выключены — включите в профиле.\nМожно создать передачу кнопкой ниже.",
            inlineButtons: menu.maxInlineButtons,
          }
        : {
            userId: update.maxUserId,
            chatId: update.chatId,
            text: "MAX не подключён к личному кабинету. Подключение выполняется в разделе «Мой профиль».",
          };
    } else if (invitation.kind === "invalid") {
      reply = { userId: update.maxUserId, chatId: update.chatId,
        text: "Не удалось определить приглашение. Перешлите одно полное сообщение со ссылкой для одной передачи." };
    } else if (recipientToken) {
      const ext = await handleExternalRecipientStart(client, {
        channel: "max",
        startPayload: recipientToken,
        chatId: update.chatId,
        messengerUserId: update.maxUserId,
      });
      reply = ext
        ? {
            userId: update.maxUserId,
            chatId: update.chatId,
            text: ext.text,
            inlineButtons: ext.requestContact
              ? [[{ type: "request_contact", text: "Отправить мой номер" }]]
              : undefined,
          }
        : {
            userId: update.maxUserId,
            chatId: update.chatId,
            text: "Приглашение недоступно.",
          };
    } else if (update.updateType === "bot_started" || manualStart) {
      if (!startPayload) {
        const { isExternalMessengerFeatureEnabled } = await import("../tan-tracker/external-messenger/config");
        if (isExternalMessengerFeatureEnabled()) {
          const { tryNativeCreateMaxMessage } = await import("../tanbot/native-create/adapters");
          const native = await tryNativeCreateMaxMessage(client, {
            chatId: update.chatId,
            maxUserId: update.maxUserId,
            text: "/start",
            recipientChatType: update.recipientChatType as string | null | undefined,
          });
          if (native) {
            reply = {
              userId: update.maxUserId,
              chatId: update.chatId,
              text: native.text,
              inlineButtons: native.inlineButtons,
            };
          }
        }
        if (!reply) {
          const account = await findAccountByMaxUserId(client, update.maxUserId);
          const { buildMainMenuInline } = await import("../tanbot/native-create/keyboards");
          const menu = buildMainMenuInline("max");
          reply = {
            userId: update.maxUserId,
            chatId: update.chatId,
            text: buildMessengerPlainStartReply({
              channelLabel: "MAX",
              linked: !!account,
              notificationsEnabled: account?.notifications_enabled ?? false,
              profileUrl: lkUrl,
            }),
            inlineButtons: menu.maxInlineButtons,
          };
        }
      } else {
        const outcome = await consumeStartTokenForMaxUser(
          pool,
          config,
          {
            startToken: startPayload,
            maxUserId: update.maxUserId,
            maxChatId: update.chatId,
            maxUsername: username,
            maxFirstName: firstName,
          },
          client,
        );
        if (outcome === "conflict") {
          reply = {
            userId: update.maxUserId,
            chatId: update.chatId,
            text: "Этот MAX уже связан с другим аккаунтом. Обратитесь к администратору.",
          };
        } else if (outcome === "invalid") {
          reply = {
            userId: update.maxUserId,
            chatId: update.chatId,
            text: "Ссылка недействительна или истекла. Запросите новую в личном кабинете.",
          };
        } else {
          const account = await findAccountByMaxUserId(client, update.maxUserId);
          if (!account) throw new Error("LINKED_MAX_ACCOUNT_NOT_FOUND");
          reply = {
            userId: update.maxUserId,
            chatId: update.chatId,
            text: buildMessengerLinkSuccessReply({
              channelLabel: "MAX",
              notificationsEnabled: account.notifications_enabled,
              phoneE164: account.phone_e164,
            }),
          };
        }
      }
    } else if (update.updateType==="message_callback" && callbackPayload && isAutomaticReceiptCallback(callbackPayload)) {
      const result=await handleAutomaticReceiptCallback(client,{payload:callbackPayload,channel:"max",
        userId:update.maxUserId,chatId:update.chatId});
      reply={userId:update.maxUserId,chatId:update.chatId,text:result.text};
    } else if (
      update.updateType === "message_callback" &&
      callbackPayload &&
      (await import("../tanbot/native-create/adapters")).isNativeCreateCallback(callbackPayload)
    ) {
      const { tryNativeCreateMaxCallback } = await import("../tanbot/native-create/adapters");
      const native = await tryNativeCreateMaxCallback(client, {
        chatId: update.chatId,
        maxUserId: update.maxUserId,
        payload: callbackPayload,
        recipientChatType,
      });
      if (native) {
        const { nativeMaxReplyExtra } = await import("../tanbot/native-create/adapters");
        const linkedStaff = await findAccountByMaxUserId(client, update.maxUserId);
        reply = {
          userId: update.maxUserId,
          chatId: update.chatId,
          text: native.text,
          inlineButtons: native.inlineButtons,
          replyExtra: nativeMaxReplyExtra(native, {
            messengerChatId: update.chatId.toString(),
            messengerUserId: update.maxUserId.toString(),
            actor: linkedStaff ? "staff" : "external",
            channel: "max",
          }),
        };
      }
    } else if (
      isTanbotHandoffCodePilotEnabled() &&
      (update.updateType === "message_callback" ||
        callbackPayload ||
        commandText?.trim().toLowerCase() === "/code" ||
        commandText?.trim().toLowerCase() === "кod" ||
        commandText?.trim().toLowerCase() === "код")
    ) {
      const handoff = await buildHandoffCodeBotReply(client, "max", {
        externalUserId: update.maxUserId,
        callbackPayload,
        commandText,
      });
      if (handoff.text) {
        reply = {
          userId: update.maxUserId,
          chatId: update.chatId,
          text: handoff.text,
          copyOnlyCode: handoff.copyOnlyCode,
          inlineButtons: handoff.maxInlineButtons,
        };
      }
    } else if (
      (Array.isArray(update.normalizedAttachments) && update.normalizedAttachments.length > 0) ||
      (Array.isArray(update.normalizedImages) && update.normalizedImages.length > 0) ||
      (typeof update.imageDownloadUrl === "string" && update.imageDownloadUrl) ||
      (typeof update.imageMediaToken === "string" && update.imageMediaToken) ||
      update.attachmentRejected === true ||
      update.imageRejected === true
    ) {
      type MaxAtt = {
        kind: import("../tanbot/external-person/max-attachment-parse").MaxAttachmentKind;
        downloadUrl: string;
        fileName: string;
        mediaToken: string | null;
        declaredSize?: number | null;
        ingestReject?: import("../tanbot/external-person/max-image-parse").MaxImageIngestReject;
      };
      const normalizedAtt = Array.isArray(update.normalizedAttachments) ?
        (update.normalizedAttachments as MaxAtt[])
      : [];
      const attachments: MaxAtt[] =
        normalizedAtt.length ?
          normalizedAtt.map((att) => ({
            kind: att.kind === "video" ? "video" : att.kind === "file" ? "file" : "image",
            downloadUrl: String(att.downloadUrl ?? ""),
            fileName: String(
              att.fileName ??
                (att.kind === "video" ? "video.mp4" : att.kind === "file" ? "file.bin" : "photo.jpg"),
            ),
            mediaToken: att.mediaToken ?? null,
            declaredSize: att.declaredSize ?? null,
            ingestReject: att.ingestReject,
          }))
        : update.attachmentRejected || update.imageRejected ?
          [
            {
              kind: "file" as const,
              downloadUrl: "",
              fileName: "document.pdf",
              mediaToken: null,
              ingestReject: "malformed" as const,
            },
          ]
        : (() => {
            type MaxImg = {
              downloadUrl: string;
              fileName: string;
              mediaToken: string | null;
              ingestReject?: import("../tanbot/external-person/max-image-parse").MaxImageIngestReject;
            };
            const normalized = Array.isArray(update.normalizedImages) ? (update.normalizedImages as MaxImg[]) : [];
            const images: MaxImg[] =
              normalized.length ?
                normalized.map((img) => ({
                  downloadUrl: String(img.downloadUrl ?? ""),
                  fileName: String(img.fileName ?? "photo.jpg"),
                  mediaToken: img.mediaToken ?? null,
                  ingestReject: img.ingestReject,
                }))
              : [
                  {
                    downloadUrl: typeof update.imageDownloadUrl === "string" ? update.imageDownloadUrl : "",
                    fileName: typeof update.imageFileName === "string" ? update.imageFileName : "photo.jpg",
                    mediaToken: typeof update.imageMediaToken === "string" ? update.imageMediaToken : null,
                  },
                ];
            return images.map((img) => ({ ...img, kind: "image" as const, declaredSize: null }));
          })();
      const linkedForAq = await findAccountByMaxUserId(client, update.maxUserId);
      if (linkedForAq && attachments[0]?.downloadUrl) {
        const api = resolveTanbotMaxMessageApi(config.botToken, loadOrkConfig().messengerDeliveryEnabled);
        const nameRow = await pool.query<{ full_name: string }>("SELECT full_name FROM users WHERE id=$1::uuid", [
          linkedForAq.user_id,
        ]);
        const attKind = attachments[0].kind === "image" ? "image" : "file";
        if (api) {
        const aqReply = await handleOrkMaxQuestionPendingAttachment(pool, api, {
          maxUserId: update.maxUserId,
          lkUserId: linkedForAq.user_id,
          lkUserName: nameRow.rows[0]?.full_name ?? "",
          downloadUrl: attachments[0].downloadUrl,
          fileName: attachments[0].fileName,
          kind: attKind,
          ownText: typeof update.text === "string" ? update.text : "",
        });
        if (aqReply) {
          if (aqReply !== "handled") await api.sendMessage({ userId: update.maxUserId, text: aqReply });
          await commitMaxUpdateReply(client, update.dedupKey, null);
          return null;
        }
        }
      }
      if (isExternalMessengerFeatureEnabled()) {
        const ext = await handleExternalPersonMaxPhoto(client, {
          chatId: update.chatId,
          maxUserId: update.maxUserId,
          downloadUrl: attachments[0]?.downloadUrl ?? "",
          fileName: attachments[0]?.fileName ?? null,
          recipientChatType,
          mediaToken: attachments[0]?.mediaToken ?? null,
          attachments,
        });
        if (ext) {
          const { nativeMaxReplyExtra } = await import("../tanbot/native-create/adapters");
          const linkedStaff = await findAccountByMaxUserId(client, update.maxUserId);
          reply = {
            userId: update.maxUserId,
            chatId: update.chatId,
            text: ext.text,
            inlineButtons: ext.inlineButtons,
            replyExtra: nativeMaxReplyExtra(
              {
                text: ext.text,
                inlineButtons: ext.inlineButtons,
                nativeMediaQueue: ext.nativeMediaQueue,
              },
              {
                messengerChatId: update.chatId.toString(),
                messengerUserId: update.maxUserId.toString(),
                actor: linkedStaff ? "staff" : "external",
                channel: "max",
              },
            ),
          };
        }
      }
    } else if (commandText) {
      const linkedStaff = await findAccountByMaxUserId(client, update.maxUserId);
      if (linkedStaff) {
        const api = resolveTanbotMaxMessageApi(config.botToken, loadOrkConfig().messengerDeliveryEnabled);
        if (api && commandText && !commandText.trim().startsWith("/")) {
          const handled = await handleOrkMaxPendingText(pool, api, {
            maxUserId: update.maxUserId,
            text: commandText,
            lkUserId: linkedStaff.user_id,
          });
          if (handled) {
            await commitMaxUpdateReply(client, update.dedupKey, null);
            return null;
          }
          const nameRow = await pool.query<{ full_name: string }>("SELECT full_name FROM users WHERE id=$1::uuid", [
            linkedStaff.user_id,
          ]);
          const qReply = await handleOrkMaxQuestionPendingText(pool, {
            maxUserId: update.maxUserId,
            text: commandText,
            lkUserId: linkedStaff.user_id,
            lkUserName: nameRow.rows[0]?.full_name ?? "",
          });
          if (qReply) {
            await api.sendMessage({ userId: update.maxUserId, text: qReply });
            await commitMaxUpdateReply(client, update.dedupKey, null);
            return null;
          }
        }
      }
      if (isExternalMessengerFeatureEnabled()) {
        if (linkedStaff) {
          const { tryNativeCreateMaxMessage } = await import("../tanbot/native-create/adapters");
          const native = await tryNativeCreateMaxMessage(client, {
            chatId: update.chatId,
            maxUserId: update.maxUserId,
            text: commandText,
            recipientChatType,
          });
          if (native) {
            const { nativeMaxReplyExtra } = await import("../tanbot/native-create/adapters");
            reply = {
              userId: update.maxUserId,
              chatId: update.chatId,
              text: native.text,
              inlineButtons: native.inlineButtons,
              replyExtra: nativeMaxReplyExtra(native, {
                messengerChatId: update.chatId.toString(),
                messengerUserId: update.maxUserId.toString(),
                actor: "staff",
                channel: "max",
              }),
            };
          }
        }
        const ext = !reply
          ? await handleExternalPersonMaxMessage(client, {
              chatId: update.chatId,
              maxUserId: update.maxUserId,
              text: commandText,
              firstName,
              recipientChatType,
            })
          : null;
        if (ext) {
          reply = {
            userId: update.maxUserId,
            chatId: update.chatId,
            text: ext.text,
            inlineButtons: ext.inlineButtons ?? (ext.requestContact
              ? [[{ type: "request_contact", text: "Отправить мой номер" }]]
              : undefined),
          };
        }
      }
      if (!reply) {
        const adapters = await import("../tanbot/native-create/adapters");
        const menu = await adapters.tryNativeCreateMaxMessage(client, {
          chatId: update.chatId, maxUserId: update.maxUserId, text: "Меню", recipientChatType,
        });
        reply = {
          userId: update.maxUserId,
          chatId: update.chatId,
          text: menu!.text,
          inlineButtons: menu!.inlineButtons,
        };
      }
    }

    if (!reply) {
      const adapters = await import("../tanbot/native-create/adapters");
      const menu = await adapters.tryNativeCreateMaxMessage(client, {
        chatId: update.chatId, maxUserId: update.maxUserId, text: "Меню", recipientChatType,
      });
      reply = {
        userId: update.maxUserId,
        chatId: update.chatId,
        text: menu!.text,
        inlineButtons: menu!.inlineButtons,
      };
    }

    await commitMaxUpdateReply(client, update.dedupKey, reply);
    return reply;
  } catch (err) {
    await markMaxUpdateFailed(client, update.dedupKey);
    throw err;
  }
}

export async function handleTanbotMaxUpdate(
  pool: Pool,
  config: TanbotMaxStage2Config,
  raw: unknown,
): Promise<{ reply: WebhookReply; dedupKey: string | null }> {
  const parsed = parseMaxWebhookUpdate(raw);
  if (!parsed.ok) {
    return { reply: null, dedupKey: null };
  }
  const { update } = parsed;
  const reply = await withTransaction((client) => processUpdateInTransaction(client, pool, config, update));
  return { reply, dedupKey: update.dedupKey };
}

/** Best-effort UI acknowledgement, not a business reply. Start after webhook
 * authentication, await in the router's finally, never hold a DB lock for it.
 * https://dev.max.ru/docs-api/methods/POST/answers/ */
export async function acknowledgeMaxCatalogCallback(
  config: TanbotMaxStage2Config, transport: MaxDeliveryTransport | null, raw: unknown,
): Promise<void> {
  if (!config.deliveryEnabled || !transport) return;
  const parsed = parseMaxWebhookUpdate(raw);
  if (!parsed.ok || !("callbackId" in parsed.update) || !parsed.update.callbackId ||
      parsed.update.recipientChatType !== "dialog" ||
      !isCatalogRequest(null, parsed.update.callbackPayload)) return;
  try {
    await transport({ token: config.botToken, userId: parsed.update.maxUserId,
      text: "", callbackId: parsed.update.callbackId,
      timeoutMs: Math.min(config.requestTimeoutMs, 1200), maxResponseBytes: config.maxResponseBytes });
  } catch {
    // A failed acknowledgement must not discard a committed reply or trigger
    // message delivery twice. Normal persisted reply/retry remains authoritative.
  }
}

export async function maybeSendMaxWebhookReply(
  pool: Pool,
  config: TanbotMaxStage2Config,
  transport: MaxDeliveryTransport | null,
  dedupKey: string | null,
  reply: WebhookReply,
): Promise<MaxDeliveryResult | null> {
  if (!reply || !transport || !config.deliveryEnabled || dedupKey == null) return null;
  return deliverMaxWebhookReply(pool, config, transport, dedupKey, reply);
}
