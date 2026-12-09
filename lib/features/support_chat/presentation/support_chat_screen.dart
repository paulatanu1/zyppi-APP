import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:zippy/core/app_settings/data/app_settings_repository.dart';
import 'package:zippy/core/theme/zyppi_theme.dart';
import 'package:zippy/core/utils/launch.dart';
import 'package:zippy/core/utils/order_id.dart';
import 'package:zippy/core/utils/snack_bar.dart';
import 'package:zippy/core/widgets/z_chrome.dart';
import 'package:zippy/core/widgets/z_motion.dart';
import 'package:zippy/features/support_chat/application/support_chat_providers.dart';
import 'package:zippy/features/support_chat/domain/support_chat.dart';
import 'package:zippy/features/report_problem/presentation/start_return.dart';
import 'package:zippy/core/common_widgets/catalog_image.dart';
import 'package:zippy/core/domain/order_item.dart';
import 'package:zippy/core/order/application/order_by_id_provider.dart';
import 'package:zippy/features/your_order/presentation/order_details_screen.dart'
    show orderStatusLabel;

/// In-app support: the Zyppi assistant answers first (a free retrieval
/// bot in Cloud Functions — functions/src/support), then hands off to the
/// team, with WhatsApp / Call as the fallback. Opened from order tracking
/// (about that order) and from Help (general).
class SupportChatScreen extends ConsumerWidget {
  const SupportChatScreen({super.key, this.orderId, this.draft});

  final String? orderId;

  /// Typed into the message box, not sent (e.g. search's "Request this
  /// product").
  final String? draft;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final request = (orderId: orderId, locale: context.locale.toString());
    final open = ref.watch(openSupportChatProvider(request));

    return Scaffold(
      backgroundColor: context.z.bg,
      body: SafeArea(
        child: open.value != null
            ? _ChatView(chatId: open.value!, orderId: orderId, draft: draft)
            : Column(
                children: [
                  _Header(chat: null),
                  Expanded(
                    child: open.hasError
                        ? _Problem(
                            message: 'supportOpenError'.tr(),
                            onRetry: () => ref.invalidate(
                              openSupportChatProvider(request),
                            ),
                          )
                        : const _MessagesSkeleton(),
                  ),
                ],
              ),
      ),
    );
  }
}

class _ChatView extends ConsumerStatefulWidget {
  const _ChatView({required this.chatId, required this.orderId, this.draft});

  final String chatId;
  final String? orderId, draft;

  @override
  ConsumerState<_ChatView> createState() => _ChatViewState();
}

class _ChatViewState extends ConsumerState<_ChatView> {
  late final _input = TextEditingController(text: widget.draft);
  bool _sending = false;

  @override
  void dispose() {
    _input.dispose();
    super.dispose();
  }

  Future<void> _send(String text, {String? quickReplyId}) async {
    final trimmed = text.trim();
    if (trimmed.isEmpty || _sending) return;
    setState(() => _sending = true);
    try {
      await ref
          .read(supportChatRepositoryProvider)
          .send(widget.chatId, trimmed, quickReplyId: quickReplyId);
      if (quickReplyId == null) _input.clear();
    } catch (_) {
      showError('supportSendError'.tr());
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  Future<void> _requestAgent() async {
    try {
      await ref.read(supportChatRepositoryProvider).requestAgent(widget.chatId);
    } catch (_) {
      showError('supportSendError'.tr());
    }
  }

  void _onQuickReply(SupportQuickReply reply) => reply.isAgent
      ? _requestAgent()
      : _send(reply.label, quickReplyId: reply.id);

  @override
  Widget build(BuildContext context) {
    final chat = ref.watch(supportChatProvider(widget.chatId)).value;
    final messagesAsync = ref.watch(supportMessagesProvider(widget.chatId));
    final messages = messagesAsync.value;

    ref.listen(supportChatProvider(widget.chatId), (_, next) {
      if ((next.value?.unreadByUser ?? 0) > 0) {
        ref.read(supportChatRepositoryProvider).markRead(widget.chatId);
      }
    });

    final status = chat?.status ?? SupportChatStatus.bot;
    final closed = status == SupportChatStatus.closed;
    // With the bot switched off (Settings → Services) the server hands every
    // message to the team: no "Talk to a person", no typing dots.
    final botOn = ref.watch(featureFlagsProvider).supportBot;

    return Column(
      children: [
        _Header(
          chat: chat,
          onTalkToPerson: botOn && status == SupportChatStatus.bot
              ? _requestAgent
              : null,
        ),
        if (widget.orderId != null) _OrderPin(orderId: widget.orderId!),
        Expanded(
          child: messages != null
              ? _Messages(
                  chatId: widget.chatId,
                  orderId: widget.orderId,
                  messages: messages,
                  typing:
                      botOn &&
                      status == SupportChatStatus.bot &&
                      messages.isNotEmpty &&
                      messages.last.from == SupportSender.user,
                  quickRepliesEnabled: botOn && status == SupportChatStatus.bot,
                  onQuickReply: _onQuickReply,
                )
              : messagesAsync.hasError
              ? _Problem(
                  message: 'supportLoadError'.tr(),
                  onRetry: () =>
                      ref.invalidate(supportMessagesProvider(widget.chatId)),
                )
              : const _MessagesSkeleton(),
        ),
        if (closed)
          Padding(
            padding: const EdgeInsets.all(ZSpace.screen),
            child: Text(
              'supportClosedNote'.tr(),
              textAlign: TextAlign.center,
              style: Theme.of(context).textTheme.bodySmall,
            ),
          )
        else
          _Composer(
            controller: _input,
            sending: _sending,
            onSend: () => _send(_input.text),
          ),
      ],
    );
  }
}

class _Header extends StatelessWidget {
  const _Header({required this.chat, this.onTalkToPerson});

  final SupportChat? chat;
  final VoidCallback? onTalkToPerson;

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    final t = Theme.of(context).textTheme;
    final (statusLabel, statusColor) = switch (chat?.status) {
      SupportChatStatus.waitingAgent => ('supportStatusWaiting'.tr(), z.warn),
      SupportChatStatus.agent => ('supportStatusAgent'.tr(), z.ok),
      SupportChatStatus.closed => ('supportStatusClosed'.tr(), z.ink3),
      _ => ('supportStatusBot'.tr(), z.ok),
    };

    return Material(
      color: z.bg,
      child: Container(
        decoration: BoxDecoration(
          border: Border(bottom: BorderSide(color: z.line)),
        ),
        padding: const EdgeInsets.fromLTRB(
          ZSpace.x1,
          ZSpace.x2,
          ZSpace.x2,
          ZSpace.x2,
        ),
        child: Row(
          children: [
            IconButton(
              tooltip: 'back'.tr(),
              constraints: const BoxConstraints.tightFor(
                width: ZSize.touch,
                height: ZSize.touch,
              ),
              onPressed: () =>
                  context.canPop() ? context.pop() : context.go('/navBar'),
              icon: Icon(Icons.arrow_back_ios_new_rounded, color: z.ink),
            ),
            // The purple Z with a status dot (redesign, 2026-12).
            ExcludeSemantics(
              child: SizedBox.square(
                dimension: 42,
                child: Stack(
                  children: [
                    Container(
                      alignment: Alignment.center,
                      decoration: BoxDecoration(
                        color: z.brand,
                        shape: BoxShape.circle,
                      ),
                      child: Text(
                        'Z',
                        style: t.titleMedium!.copyWith(
                          color: z.onBrand,
                          fontWeight: FontWeight.w800,
                        ),
                      ),
                    ),
                    Positioned(
                      right: 0,
                      bottom: 0,
                      child: Container(
                        width: 12,
                        height: 12,
                        decoration: BoxDecoration(
                          color: statusColor,
                          shape: BoxShape.circle,
                          border: Border.all(color: z.bg, width: 2),
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
            const SizedBox(width: ZSpace.x3),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    'supportChatTitle'.tr(),
                    style: t.titleMedium,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                  Row(
                    children: [
                      Container(
                        width: 8,
                        height: 8,
                        decoration: BoxDecoration(
                          color: statusColor,
                          shape: BoxShape.circle,
                        ),
                      ),
                      const SizedBox(width: ZSpace.x1),
                      Flexible(
                        child: Text(
                          // The order itself is pinned under the header.
                          statusLabel,
                          style: t.bodySmall,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
            if (onTalkToPerson != null)
              IconButton(
                tooltip: 'supportTalkToPerson'.tr(),
                constraints: const BoxConstraints.tightFor(
                  width: ZSize.touch,
                  height: ZSize.touch,
                ),
                onPressed: onTalkToPerson,
                icon: Icon(Icons.headset_mic_outlined, color: z.ink),
              ),
          ],
        ),
      ),
    );
  }
}

class _Messages extends StatelessWidget {
  const _Messages({
    required this.chatId,
    required this.orderId,
    required this.messages,
    required this.typing,
    required this.quickRepliesEnabled,
    required this.onQuickReply,
  });

  final String chatId;
  final String? orderId;
  final List<SupportMessage> messages;
  final bool typing;
  final bool quickRepliesEnabled;
  final ValueChanged<SupportQuickReply> onQuickReply;

  @override
  Widget build(BuildContext context) {
    if (messages.isEmpty) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(ZSpace.x6),
          child: Text(
            'supportEmpty'.tr(),
            textAlign: TextAlign.center,
            style: Theme.of(context).textTheme.bodyLarge,
          ),
        ),
      );
    }

    // Newest at the bottom; reversed so the list starts scrolled there.
    final items = <Widget>[
      if (typing) const _Typing(key: ValueKey('typing')),
      for (var i = messages.length - 1; i >= 0; i--)
        ZEntrance(
          key: ValueKey(messages[i].id),
          child: _MessageTile(
            chatId: chatId,
            orderId: orderId,
            message: messages[i],
            // Chips only under the newest message, while the bot answers.
            quickReplies: i == messages.length - 1 && quickRepliesEnabled
                ? messages[i].quickReplies
                : const [],
            onQuickReply: onQuickReply,
          ),
        ),
    ];
    return ListView.separated(
      reverse: true,
      padding: const EdgeInsets.all(ZSpace.screen),
      itemCount: items.length,
      separatorBuilder: (_, _) => const SizedBox(height: ZSpace.x3),
      itemBuilder: (_, i) => items[i],
    );
  }
}

class _MessageTile extends StatelessWidget {
  const _MessageTile({
    required this.chatId,
    required this.orderId,
    required this.message,
    required this.quickReplies,
    required this.onQuickReply,
  });

  final String chatId;
  final String? orderId;
  final SupportMessage message;
  final List<SupportQuickReply> quickReplies;
  final ValueChanged<SupportQuickReply> onQuickReply;

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    final t = Theme.of(context).textTheme;

    if (message.from == SupportSender.system) {
      return Container(
        padding: const EdgeInsets.all(ZSpace.x3),
        decoration: BoxDecoration(
          color: z.blueSoft,
          borderRadius: ZRadius.all(ZRadius.card),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              message.text,
              textAlign: TextAlign.center,
              style: t.bodyMedium!.copyWith(color: z.ink),
            ),
            if (message.showContactOptions) const _ContactOptions(),
          ],
        ),
      );
    }

    final mine = message.from == SupportSender.user;
    final bubble = ConstrainedBox(
      constraints: BoxConstraints(
        maxWidth: MediaQuery.sizeOf(context).width * .78,
      ),
      child: Container(
        padding: const EdgeInsets.symmetric(
          horizontal: ZSpace.x4,
          vertical: ZSpace.x3,
        ),
        decoration: BoxDecoration(
          color: mine ? z.brand : z.surface,
          border: mine ? null : Border.all(color: z.line),
          borderRadius: BorderRadius.only(
            topLeft: const Radius.circular(ZRadius.card),
            topRight: const Radius.circular(ZRadius.card),
            bottomLeft: Radius.circular(mine ? ZRadius.card : ZRadius.badge),
            bottomRight: Radius.circular(mine ? ZRadius.badge : ZRadius.card),
          ),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: [
            if (message.from == SupportSender.agent)
              Padding(
                padding: const EdgeInsets.only(bottom: ZSpace.x1),
                child: Text(
                  'supportStatusAgent'.tr(),
                  style: t.labelSmall!.copyWith(color: z.brandText),
                ),
              ),
            Text(
              message.text,
              style: t.bodyLarge!.copyWith(color: mine ? z.onBrand : z.ink),
            ),
            if (message.showReturnFlow)
              StartReturnButton(chatId: chatId, orderId: orderId),
          ],
        ),
      ),
    );

    return Column(
      crossAxisAlignment: mine
          ? CrossAxisAlignment.end
          : CrossAxisAlignment.start,
      children: [
        bubble,
        if (quickReplies.isNotEmpty) ...[
          const SizedBox(height: ZSpace.x2),
          Wrap(
            spacing: ZSpace.x2,
            runSpacing: ZSpace.x2,
            children: [
              for (final reply in quickReplies)
                ZChip(
                  label: reply.label,
                  icon: reply.isAgent ? Icons.headset_mic_outlined : null,
                  onTap: () => onQuickReply(reply),
                ),
            ],
          ),
        ],
      ],
    );
  }
}

/// WhatsApp / Call buttons under the hand-off message (same numbers as
/// the Help sheet).
class _ContactOptions extends ConsumerWidget {
  const _ContactOptions();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final phone = ref.watch(supportPhoneProvider);
    final whatsApp = ref.watch(supportWhatsAppProvider);
    if (phone.isEmpty) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.only(top: ZSpace.x3),
      child: Wrap(
        alignment: WrapAlignment.center,
        spacing: ZSpace.x2,
        runSpacing: ZSpace.x2,
        children: [
          OutlinedButton.icon(
            onPressed: () => openExternal(
              whatsAppUri(whatsApp, message: 'helpMessage'.tr()),
            ),
            icon: const Icon(Icons.chat_outlined),
            label: Text('helpWhatsApp'.tr()),
          ),
          OutlinedButton.icon(
            onPressed: () => openExternal(phoneUri('+$phone')),
            icon: const Icon(Icons.call_outlined),
            label: Text('helpCall'.tr()),
          ),
        ],
      ),
    );
  }
}

class _Typing extends StatelessWidget {
  const _Typing({super.key});

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    return Semantics(
      label: 'supportTyping'.tr(),
      child: Align(
        alignment: Alignment.centerLeft,
        child: Container(
          padding: const EdgeInsets.symmetric(
            horizontal: ZSpace.x4,
            vertical: ZSpace.x3,
          ),
          decoration: BoxDecoration(
            color: z.surface,
            boxShadow: z.cardShadow,
            borderRadius: ZRadius.all(ZRadius.card),
          ),
          child: ExcludeSemantics(
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                for (var i = 0; i < 3; i++) ...[
                  if (i > 0) const SizedBox(width: ZSpace.x1),
                  ZLoop(
                    phase: i / 3,
                    child: Container(
                      width: 8,
                      height: 8,
                      decoration: BoxDecoration(
                        color: z.ink3,
                        shape: BoxShape.circle,
                      ),
                    ),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _Composer extends StatelessWidget {
  const _Composer({
    required this.controller,
    required this.sending,
    required this.onSend,
  });

  final TextEditingController controller;
  final bool sending;
  final VoidCallback onSend;

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    return Material(
      color: z.surface,
      child: Container(
        decoration: BoxDecoration(
          color: z.surface,
          border: Border(top: BorderSide(color: z.line)),
        ),
        padding: const EdgeInsets.fromLTRB(
          ZSpace.screen,
          ZSpace.x2,
          ZSpace.x2,
          ZSpace.x2,
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.end,
          children: [
            Expanded(
              child: TextField(
                controller: controller,
                minLines: 1,
                maxLines: 4,
                maxLength: 1000,
                textInputAction: TextInputAction.send,
                textCapitalization: TextCapitalization.sentences,
                onSubmitted: (_) => onSend(),
                decoration: InputDecoration(
                  hintText: 'supportComposerHint'.tr(),
                  counterText: '',
                  border: _pill(z.line2),
                  enabledBorder: _pill(z.line2),
                  focusedBorder: _pill(z.brand),
                ),
              ),
            ),
            const SizedBox(width: ZSpace.x2),
            IconButton.filled(
              tooltip: 'supportSend'.tr(),
              style: IconButton.styleFrom(
                backgroundColor: z.brand,
                foregroundColor: z.onBrand,
                minimumSize: const Size.square(ZSize.input),
                shape: const CircleBorder(),
              ),
              onPressed: sending ? null : onSend,
              icon: const Icon(Icons.send_rounded),
            ),
          ],
        ),
      ),
    );
  }
}

OutlineInputBorder _pill(Color color) => OutlineInputBorder(
  borderRadius: ZRadius.all(999),
  borderSide: BorderSide(color: color),
);

/// The order this chat is about, pinned above the messages: item photos,
/// number and status; opens the order.
class _OrderPin extends ConsumerWidget {
  const _OrderPin({required this.orderId});

  final String orderId;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final z = context.z;
    final t = Theme.of(context).textTheme;
    final order = ref.watch(orderByIdProvider(orderId)).value;
    final photos = [
      for (final item in order?.items ?? const <OrderItem>[])
        if (item.image != null) item.image!,
    ].take(3).toList();

    return Padding(
      padding: const EdgeInsets.fromLTRB(
        ZSpace.screen,
        ZSpace.x3,
        ZSpace.screen,
        0,
      ),
      child: Material(
        color: z.surface,
        borderRadius: ZRadius.all(ZRadius.card),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: () => context.push('/orderDetailsScreen?orderId=$orderId'),
          child: Container(
            constraints: const BoxConstraints(minHeight: ZSize.touch + 12),
            padding: const EdgeInsets.all(ZSpace.x2 + 2),
            decoration: BoxDecoration(
              borderRadius: ZRadius.all(ZRadius.card),
              border: Border.all(color: z.line),
            ),
            child: Row(
              children: [
                if (photos.isEmpty)
                  Container(
                    width: 40,
                    height: 40,
                    decoration: BoxDecoration(
                      color: z.brandSoft,
                      borderRadius: ZRadius.all(12),
                    ),
                    child: Icon(
                      Icons.receipt_long_rounded,
                      size: 20,
                      color: z.brandText,
                    ),
                  )
                else
                  SizedBox(
                    width: 36.0 + 24 * (photos.length - 1),
                    height: 36,
                    child: Stack(
                      children: [
                        for (final (i, image) in photos.indexed)
                          Positioned(
                            left: 24.0 * i,
                            child: Container(
                              width: 36,
                              height: 36,
                              clipBehavior: Clip.antiAlias,
                              decoration: BoxDecoration(
                                color: z.surface2,
                                borderRadius: ZRadius.all(10),
                                border: Border.all(color: z.surface, width: 2),
                              ),
                              child: CatalogImage(image: image),
                            ),
                          ),
                      ],
                    ),
                  ),
                const SizedBox(width: ZSpace.x3),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        'supportAboutOrder'.tr(args: [shortOrderId(orderId)]),
                        style: t.labelLarge,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                      if (order != null)
                        Text(
                          orderStatusLabel(order.status),
                          style: t.bodySmall!.copyWith(color: z.ink2),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                    ],
                  ),
                ),
                Icon(Icons.chevron_right_rounded, color: z.ink3),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _MessagesSkeleton extends StatelessWidget {
  const _MessagesSkeleton();

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.all(ZSpace.screen),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const ZSkeleton(width: 240, height: 64),
          const SizedBox(height: ZSpace.x3),
          Align(
            alignment: Alignment.centerRight,
            child: const ZSkeleton(width: 160, height: 44),
          ),
          const SizedBox(height: ZSpace.x3),
          const ZSkeleton(width: 200, height: 44),
        ],
      ),
    );
  }
}

class _Problem extends StatelessWidget {
  const _Problem({required this.message, required this.onRetry});

  final String message;
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(ZSpace.x6),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(
              message,
              textAlign: TextAlign.center,
              style: Theme.of(context).textTheme.bodyLarge,
            ),
            const SizedBox(height: ZSpace.x3),
            TextButton(onPressed: onRetry, child: Text('retry'.tr())),
          ],
        ),
      ),
    );
  }
}
