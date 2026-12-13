import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { DeliveryMark } from '../src/ui/DeliveryMark';
import { MessageBubble } from '../src/ui/MessageBubble';
import type { Message } from '@orbit/client-core';

describe('DeliveryMark', () => {
  it('read shows two ticks labelled Read', () => {
    const { container } = render(<DeliveryMark status="read" />);
    expect(screen.getByRole('img', { name: 'Read' })).toBeInTheDocument();
    expect(container.querySelectorAll('svg')).toHaveLength(2);
  });

  it('sent stays one decorative tick', () => {
    const { container } = render(<DeliveryMark status="sent" />);
    expect(screen.queryByRole('img', { name: 'Read' })).toBeNull();
    expect(container.querySelectorAll('svg')).toHaveLength(1);
  });

  it('a read message bubble shows the Read mark', () => {
    const m: Message = { id: 'a'.repeat(22), conversation: 'bob', direction: 'out', body: 'hi', at: 1000, cursor: '0001', status: 'read' };
    render(<MessageBubble message={m} peer="bob" onRetry={() => {}} onDiscard={() => {}} />);
    expect(screen.getByRole('img', { name: 'Read' })).toBeInTheDocument();
  });
});
