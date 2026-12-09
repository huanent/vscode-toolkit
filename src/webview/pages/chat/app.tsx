import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChatData, ChatExecutionResult, ChatRequest, ChatUpdate } from '@/features/chat/protocol';
import { mountWebview } from '@/webview/bootstrap';
import { CopyButton } from '@/webview/components/copy-button';
import { Button } from '@/webview/components/ui/button';
import { Empty } from '@/webview/components/ui/empty';
import { ErrorMessage } from '@/webview/components/ui/error-message';
import { Icon } from '@/webview/components/ui/icons';
import { Loading } from '@/webview/components/ui/loading';
import { ChatHistory } from '@/webview/pages/chat/components/chat-history';
import { ChatInput } from '@/webview/pages/chat/components/chat-input';
import { ChatMessage } from '@/webview/pages/chat/components/chat-message';
import { ChatNavigation } from '@/webview/pages/chat/components/chat-navigation';
import { ChatPrompts } from '@/webview/pages/chat/components/chat-prompts';
import { chatProverbs } from '@/webview/pages/chat/components/chat-proverbs';
import { postToHost, useHostData } from '@/webview/utils/host-data';
import '@/webview/styles.css';

function request(message: ChatRequest): void {
  postToHost(message);
}

function copyMessage(index: number): void {
  request({ type: 'copy', index });
}

function canScrollToLatest(container: HTMLDivElement): boolean {
  const maxScrollTop = container.scrollHeight - container.clientHeight;
  return maxScrollTop > 0 && maxScrollTop - container.scrollTop > 2;
}

function ChatEmpty() {
  const [proverb] = useState(() => chatProverbs[Math.floor(Math.random() * chatProverbs.length)]);
  return <Empty icon="comment-discussion" title={proverb} />;
}

function App() {
  const [initialData] = useState<ChatData>(() => ({
    chat: { id: '', modelId: '', messages: [] },
    history: [],
    models: [],
    templates: [],
    systemPrompt: '',
    busy: false,
  }));
  const state = useHostData<ChatData, ChatUpdate>((message, previous) =>
    message.type === 'chatUpdated' && previous.status === 'loaded'
      ? { status: 'loaded', data: message.data }
      : undefined,
  );
  if (state.status === 'error') return <ErrorMessage message={state.message} />;
  return <Chat data={state.status === 'loaded' ? state.data : initialData} />;
}

function Chat({ data }: { data: ChatData }) {
  const [selectedModel, setSelectedModel] = useState('');
  const [pending, setPending] = useState(false);
  const [executionResult, setExecutionResult] = useState<ChatExecutionResult>();
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  const [activeAnchor, setActiveAnchor] = useState<number>();
  const [editing, setEditing] = useState<{ chatId: string; index: number; content: string }>();
  const [insertion, setInsertion] = useState<{ content: string; id: number }>();
  const scrollRef = useRef<HTMLDivElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const modelId =
    [selectedModel, data.chat.modelId, data.models[0]?.value].find((id) =>
      data.models.some((model) => model.value === id),
    ) || '';
  const busy = data.busy || pending;
  const title = data.chat.title || data.history.find((entry) => entry.id === data.chat.id)?.title || 'New chat';

  useEffect(() => {
    const onMessage = (event: MessageEvent<ChatExecutionResult>) => {
      if (event.data?.type !== 'chatExecutionCompleted') return;
      setPending(false);
      setExecutionResult(event.data);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  useEffect(() => {
    setEditing(undefined);
    followRef.current = true;
    setAwayFromBottom(false);
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
    lastScrollTopRef.current = scrollRef.current?.scrollTop ?? 0;
  }, [data.chat.id]);

  useEffect(() => {
    const container = scrollRef.current;
    if (container) {
      if (followRef.current) {
        container.scrollTo({ top: container.scrollHeight });
        lastScrollTopRef.current = container.scrollTop;
      }
      setAwayFromBottom(canScrollToLatest(container));
    }
    updateActiveAnchor();
  }, [data.chat.messages]);

  useEffect(() => {
    const container = scrollRef.current;
    const messages = messagesRef.current;
    if (!container || !messages) return;
    const observer = new ResizeObserver(() => setAwayFromBottom(canScrollToLatest(container)));
    observer.observe(container);
    observer.observe(messages);
    return () => observer.disconnect();
  }, []);

  function updateActiveAnchor(): void {
    const container = scrollRef.current;
    if (!container) return;
    const anchors = data.chat.messages.flatMap((message, index) => {
      if (message.role !== 'user') return [];
      const element = container.querySelector<HTMLElement>(`[data-message-index="${index}"]`);
      return element ? [{ index, element }] : [];
    });
    const threshold = container.getBoundingClientRect().top + 32;
    const atBottom =
      container.scrollHeight > container.clientHeight &&
      container.scrollHeight - container.scrollTop - container.clientHeight < 2;
    const current = atBottom
      ? anchors.at(-1)
      : (anchors.findLast(({ element }) => element.getBoundingClientRect().top <= threshold) ?? anchors[0]);
    setActiveAnchor(current?.index);
  }

  function send(content: string, index?: number): void {
    if (busy || !content.trim() || !modelId) return;
    followRef.current = true;
    setAwayFromBottom(false);
    setPending(true);
    request({ type: 'send', content, modelId, index });
  }

  const regenerate = useCallback((): void => {
    if (busy || !modelId) return;
    followRef.current = true;
    setAwayFromBottom(false);
    setPending(true);
    request({ type: 'regenerate', modelId });
  }, [busy, modelId]);

  return (
    <main className="relative flex h-screen min-w-0 flex-col bg-(--vscode-editor-background) text-(--vscode-editor-foreground)">
      <header className="relative flex shrink-0 items-center gap-2 px-3 py-1">
        <div className="z-10 flex items-center gap-1">
          <ChatHistory
            history={data.history}
            activeId={data.chat.id}
            disabled={busy}
            onSelect={(id) => request({ type: 'open', id })}
            onDelete={(id) => request({ type: 'delete', id })}
          />
          <Button
            variant="ghost"
            title="New chat"
            aria-label="New chat"
            disabled={busy}
            onClick={() => request({ type: 'new' })}
          >
            <Icon name="add" />
          </Button>
        </div>
        <div className="flex-1">
          <div className="pointer-events-none absolute inset-0 mx-auto flex w-full max-w-3xl items-center px-20">
            <div className="text-sm pointer-events-auto w-full truncate text-center font-semibold" title={title}>
              {title}
            </div>
          </div>
        </div>
        <div className="z-10 flex shrink-0 items-center gap-1">
          <ChatPrompts
            templates={data.templates}
            systemPrompt={data.systemPrompt}
            onInsert={(content) => setInsertion({ content, id: Date.now() })}
            onSave={(template) => request({ type: 'saveTemplate', template })}
            onDelete={(id) => request({ type: 'deleteTemplate', id })}
            onSaveSystem={(content) => request({ type: 'saveSystemPrompt', content })}
          />
          <CopyButton
            icon="share"
            title="Copy conversation as Markdown"
            copiedTitle="Conversation copied"
            disabled={!data.chat.messages.some((message) => message.content.trim())}
            onCopy={() => request({ type: 'share' })}
          />
        </div>
      </header>
      <div className="relative min-h-0 flex-1">
        <div className="relative mx-auto h-full w-full max-w-3xl">
          <ChatNavigation
            messages={data.chat.messages}
            activeAnchor={activeAnchor}
            onNavigate={(index) => {
              const container = scrollRef.current;
              const target = container?.querySelector<HTMLElement>(`[data-message-index="${index}"]`);
              if (!container || !target) return;
              container.scrollTo({
                top: container.scrollTop + target.getBoundingClientRect().top - container.getBoundingClientRect().top,
              });
              lastScrollTopRef.current = container.scrollTop;
              const away = canScrollToLatest(container);
              followRef.current = !away;
              setAwayFromBottom(away);
            }}
          />
          <div
            ref={scrollRef}
            className="h-full w-full min-w-0 overflow-y-auto px-3"
            onScroll={(event) => {
              const target = event.currentTarget;
              const away = canScrollToLatest(target);
              if (!away) {
                followRef.current = true;
              } else if (target.scrollTop < lastScrollTopRef.current) {
                followRef.current = false;
              }
              lastScrollTopRef.current = target.scrollTop;
              setAwayFromBottom(away);
              updateActiveAnchor();
            }}
          >
            <div ref={messagesRef} className="flex min-h-full w-full flex-col gap-6 py-6">
              {data.chat.id && data.chat.messages.length === 0 && !busy && (
                <div className="flex flex-1 items-center justify-center text-xs">
                  <ChatEmpty key={data.chat.id} />
                </div>
              )}
              {data.chat.messages.map((message, index) => {
                const generating = data.busy && message.role === 'assistant' && index === data.chat.messages.length - 1;
                return (
                  <div key={`${data.chat.id}-${index}`} data-message-index={index}>
                    <ChatMessage
                      message={message}
                      index={index}
                      generating={generating}
                      onCopy={copyMessage}
                      onEdit={
                        message.role === 'user' && !busy && !!modelId
                          ? (content, index) => setEditing({ chatId: data.chat.id, index, content })
                          : undefined
                      }
                      onRegenerate={
                        message.role === 'assistant' && index === data.chat.messages.length - 1 ? regenerate : undefined
                      }
                    />
                  </div>
                );
              })}
              {busy && (!data.busy || data.chat.messages.at(-1)?.role !== 'assistant') && (
                <Loading label="Responding..." />
              )}
            </div>
          </div>
        </div>
        {awayFromBottom && (
          <div className="absolute bottom-3 left-1/2 -translate-x-1/2">
            <Button
              variant="secondary"
              title="Scroll to latest message"
              aria-label="Scroll to latest message"
              onClick={() => {
                followRef.current = true;
                setAwayFromBottom(false);
                scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
              }}
            >
              <Icon name="arrow-down" />
            </Button>
          </div>
        )}
      </div>
      <div className="mx-auto w-full max-w-3xl px-3 shrink-0 pb-2 pt-1">
        {data.modelStatus && (
          <div className="mb-2 text-xs text-(--vscode-descriptionForeground)" role="status">
            {data.modelStatus}
          </div>
        )}
        <ChatInput
          key={data.chat.id}
          chatId={data.chat.id}
          editing={editing?.chatId === data.chat.id ? editing : undefined}
          insertion={insertion}
          models={data.models}
          modelId={modelId}
          busy={busy}
          canStop={data.busy}
          executionResult={executionResult}
          onModelChange={(value) => {
            setSelectedModel(value);
            request({ type: 'selectModel', modelId: value });
          }}
          onSend={send}
          onCancelEdit={() => setEditing(undefined)}
          onStop={() => request({ type: 'stop' })}
        />
      </div>
    </main>
  );
}

mountWebview('root', <App />);
