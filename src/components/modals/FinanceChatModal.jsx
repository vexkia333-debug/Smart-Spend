import React, { useState, useEffect, useRef } from 'react';
import {
  Sparkles,
  X,
  Send,
  RotateCcw,
  Bot,
  ChevronDown,
  ChevronUp,
  Pencil,
  MessageCircle
} from 'lucide-react';
import { formatTxTime } from '../../utils/formatters.js';

const SESSION_KEY = 'smartspend_finance_chat_v1';

/**
 * Render markdown rất nhẹ (**bold** và xuống dòng) an toàn tuyệt đối (không dangerouslySetInnerHTML)
 */
function renderFormattedText(text) {
  if (!text) return null;
  const lines = String(text).split('\n');
  return lines.map((line, lineIdx) => {
    const tokens = line.split(/(\*\*[^*]+\*\*)/g);
    return (
      <div key={lineIdx} className={line.trim() === '' ? 'fchat-line-spacer' : 'fchat-line'}>
        {tokens.map((tok, i) => {
          if (tok.startsWith('**') && tok.endsWith('**') && tok.length > 4) {
            return <strong key={i}>{tok.slice(2, -2)}</strong>;
          }
          return <React.Fragment key={i}>{tok}</React.Fragment>;
        })}
      </div>
    );
  });
}

function EvidenceTxList({ transactions = [], formatVND, onSelectTransaction }) {
  const [expanded, setExpanded] = useState(false);
  if (!transactions || transactions.length === 0) return null;

  const visible = expanded ? transactions : transactions.slice(0, 3);
  const remaining = transactions.length - 3;

  return (
    <div className="fchat-tx-box">
      <div className="fchat-tx-header">Giao dịch dẫn chứng ({transactions.length})</div>
      <div className="fchat-tx-list">
        {visible.map((tx) => {
          const isIncome = tx.type === 'INCOME';
          return (
            <button
              key={tx.id}
              type="button"
              className="fchat-tx-item"
              onClick={() => onSelectTransaction && onSelectTransaction(tx)}
              title="Bấm để xem hoặc chỉnh sửa giao dịch"
            >
              <div className="fchat-tx-left">
                <span className="fchat-tx-desc">{tx.description || tx.category_name || 'Giao dịch'}</span>
                <span className="fchat-tx-meta">
                  {tx.category_name || 'Khác'} • {formatTxTime(tx.transaction_time, tx.created_at) || tx.date_iso}
                </span>
              </div>
              <div className="fchat-tx-right">
                <span className={`fchat-tx-amt tabular-nums ${isIncome ? 'is-income' : 'is-expense'}`}>
                  {isIncome ? '+' : '-'}
                  {formatVND(tx.amount)}
                </span>
                <Pencil size={12} className="fchat-tx-edit-icon" />
              </div>
            </button>
          );
        })}
      </div>
      {remaining > 0 && (
        <button
          type="button"
          className="fchat-tx-toggle"
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? (
            <>
              Thu gọn <ChevronUp size={13} />
            </>
          ) : (
            <>
              Xem thêm {remaining} giao dịch <ChevronDown size={13} />
            </>
          )}
        </button>
      )}
    </div>
  );
}

export default function FinanceChatModal({
  isOpen,
  onOpen,
  onClose,
  authFetch,
  formatVND,
  onEditTransaction
}) {
  const [messages, setMessages] = useState(() => {
    try {
      const saved = sessionStorage.getItem(SESSION_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {}
    return [];
  });
  const [input, setInput] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [dragY, setDragY] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const dragStartRef = useRef({ y: 0, time: 0, active: false });
  const messagesEndRef = useRef(null);
  const inputRef = useRef(null);

  useEffect(() => {
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(messages.slice(-24)));
    } catch {}
  }, [messages]);

  useEffect(() => {
    if (isOpen) {
      setTimeout(() => {
        messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
      }, 80);
    }
  }, [isOpen, messages, isLoading]);

  const handleReset = () => {
    setMessages([]);
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch {}
  };

  const handleSend = async (overrideText) => {
    const q = String(overrideText ?? input).trim();
    if (!q || isLoading) return;

    const userMsg = {
      id: `u_${Date.now()}`,
      role: 'user',
      content: q
    };

    const nextHistory = messages
      .slice(-6)
      .map((m) => ({ role: m.role, content: m.content }));

    setMessages((prev) => [...prev, userMsg]);
    setInput('');
    setIsLoading(true);

    try {
      const res = await authFetch('/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: q, history: nextHistory })
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || 'Không thể kết nối trợ lý AI lúc này.');
      }

      const aiMsg = {
        id: `a_${Date.now()}`,
        role: 'assistant',
        content: data.reply || 'Đã tra cứu xong dữ liệu của bạn.',
        metrics: Array.isArray(data.metrics) ? data.metrics : [],
        transactions: Array.isArray(data.transactions) ? data.transactions : []
      };
      setMessages((prev) => [...prev, aiMsg]);
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          id: `e_${Date.now()}`,
          role: 'assistant',
          isError: true,
          content: err.message || 'Có lỗi xảy ra khi tra cứu dữ liệu tài chính.'
        }
      ]);
    } finally {
      setIsLoading(false);
    }
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    handleSend();
  };

  const handleSelectEvidenceTx = (tx) => {
    if (!onEditTransaction) return;
    onClose();
    onEditTransaction(tx);
  };

  // Hỗ trợ kéo header xuống để đóng Bottom Sheet trên mobile
  const handleDragStart = (e) => {
    if (e.target.closest('button')) return;
    const touch = e.touches?.[0];
    if (!touch) return;
    dragStartRef.current = { y: touch.clientY, time: Date.now(), active: true };
    setIsDragging(true);
  };

  const handleDragMove = (e) => {
    if (!dragStartRef.current.active) return;
    const touch = e.touches?.[0];
    if (!touch) return;
    const delta = touch.clientY - dragStartRef.current.y;
    if (delta > 0) {
      setDragY(delta);
    } else {
      setDragY(0);
    }
  };

  const handleDragEnd = () => {
    if (!dragStartRef.current.active) return;
    const elapsed = Math.max(1, Date.now() - dragStartRef.current.time);
    const velocity = dragY / elapsed; // px/ms
    const shouldClose = dragY > 100 || (dragY > 36 && velocity > 0.45);

    dragStartRef.current.active = false;
    setIsDragging(false);
    setDragY(0);

    if (shouldClose) {
      onClose();
    }
  };

  return (
    <>
      {/* Nút nổi (Floating Action Button) mở Trợ lý AI Chat */}
      {!isOpen && (
        <button
          type="button"
          className="fchat-fab"
          onClick={onOpen}
          title="Hỏi đáp AI với dữ liệu tài chính"
          aria-label="Mở trợ lý AI hỏi đáp tài chính"
        >
          <span className="fchat-fab-pulse" aria-hidden="true" />
          <MessageCircle size={22} />
          <Sparkles size={12} className="fchat-fab-sparkle" />
        </button>
      )}

      {/* Drawer / Modal Chat */}
      {isOpen && (
        <div
          className="fchat-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget) onClose();
          }}
        >
          <div
            className={`fchat-panel ${isDragging ? 'is-dragging' : ''}`}
            role="dialog"
            aria-modal="true"
            aria-label="Trợ lý AI tài chính"
            style={dragY > 0 ? { transform: `translateY(${dragY}px)` } : undefined}
          >
            {/* Header (hỗ trợ kéo xuống để đóng trên mobile) */}
            <div
              className="fchat-header"
              onTouchStart={handleDragStart}
              onTouchMove={handleDragMove}
              onTouchEnd={handleDragEnd}
              onTouchCancel={handleDragEnd}
            >
              <div className="fchat-drag-handle" aria-hidden="true" />
              <div className="fchat-header-row">
                <div className="fchat-header-title">
                  <div className="fchat-avatar">
                    <Bot size={18} />
                  </div>
                  <div>
                    <h3>Trợ lý AI Tài chính</h3>
                    <p>Hỏi đáp trực tiếp trên sổ chi tiêu thật của bạn</p>
                  </div>
                </div>
                <div className="fchat-header-actions">
                  {messages.length > 0 && (
                    <button
                      type="button"
                      className="fchat-icon-btn"
                      onClick={handleReset}
                      title="Cuộc trò chuyện mới"
                      aria-label="Cuộc trò chuyện mới"
                    >
                      <RotateCcw size={15} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="fchat-icon-btn"
                    onClick={onClose}
                    title="Đóng"
                    aria-label="Đóng"
                  >
                    <X size={17} />
                  </button>
                </div>
              </div>
            </div>

            {/* Body */}
            <div className="fchat-messages">
              {messages.length === 0 ? (
                <div className="fchat-welcome">
                  <div className="fchat-welcome-badge">
                    <Sparkles size={14} />
                    <span>Tra cứu chính xác 100% từ dữ liệu thật</span>
                  </div>
                  <h4>Bạn muốn kiểm tra khoản nào hôm nay?</h4>
                  <p>
                    Hỏi tự nhiên bằng tiếng Việt — hệ thống tự truy vấn sổ giao dịch, ví, nợ trả hộ và quỹ tiết kiệm của bạn.
                  </p>
                </div>
              ) : (
                <>
                  {messages.map((msg) => (
                    <div
                      key={msg.id}
                      className={`fchat-msg-row ${msg.role === 'user' ? 'is-user' : 'is-assistant'}`}
                    >
                      <div className={`fchat-bubble ${msg.isError ? 'is-error' : ''}`}>
                        {renderFormattedText(msg.content)}

                        {msg.metrics && msg.metrics.length > 0 && (
                          <div className="fchat-metrics-grid">
                            {msg.metrics.map((m, idx) => (
                              <div key={idx} className={`fchat-metric-pill tone-${m.tone || 'neutral'}`}>
                                <span className="fchat-metric-label">{m.label}</span>
                                <strong className="fchat-metric-val tabular-nums">{m.value}</strong>
                              </div>
                            ))}
                          </div>
                        )}

                        {msg.transactions && msg.transactions.length > 0 && (
                          <EvidenceTxList
                            transactions={msg.transactions}
                            formatVND={formatVND}
                            onSelectTransaction={handleSelectEvidenceTx}
                          />
                        )}
                      </div>
                    </div>
                  ))}

                  {isLoading && (
                    <div className="fchat-msg-row is-assistant">
                      <div className="fchat-bubble fchat-loading-bubble">
                        <span className="fchat-dots">
                          <i />
                          <i />
                          <i />
                        </span>
                        <span>Đang tra cứu sổ chi tiêu...</span>
                      </div>
                    </div>
                  )}
                </>
              )}
              <div ref={messagesEndRef} />
            </div>

            {/* Footer Input */}
            <form className="fchat-input-bar" onSubmit={handleSubmit}>
              <input
                ref={inputRef}
                type="text"
                className="fchat-input"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="VD: Tháng này tiêu bao nhiêu cho cà phê?"
                maxLength={500}
                disabled={isLoading}
              />
              <button
                type="submit"
                className="fchat-send-btn"
                disabled={isLoading || !input.trim()}
                aria-label="Gửi câu hỏi"
              >
                <Send size={16} />
              </button>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
