import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { GanaBiviLogo } from './GanaBiviLogo';

describe('Sistema de identidad visual GanaBivi', () => {
  it('1. Renderiza variante horizontal a color con logotipo GanaBivi, emblema oficial y subtítulo', () => {
    const { container } = render(
      <GanaBiviLogo variant="horizontal" tone="color" size={44} subtitle="Agritech Ganadero" />
    );

    expect(screen.getByText('Gana')).toBeInTheDocument();
    expect(screen.getByText('Bivi')).toBeInTheDocument();
    expect(screen.getByText('Agritech Ganadero')).toBeInTheDocument();

    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    expect(img).toHaveAttribute('src', '/brand/ganabivi-symbol.png');
    expect(img).toHaveAttribute('width', '44');
    expect(img).toHaveAttribute('height', '44');
    expect(img).toHaveAttribute('aria-hidden', 'true');
  });

  it('2. Renderiza variante vertical blanca para fondos oscuros con emblema negativo', () => {
    const { container } = render(
      <GanaBiviLogo variant="vertical" tone="white" size={56} subtitle="Gestión Ganadera" />
    );

    expect(screen.getByText('Gestión Ganadera')).toBeInTheDocument();
    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    expect(img).toHaveAttribute('src', '/brand/ganabivi-symbol-white.png');
    expect(container.querySelector('.text-white')).not.toBeNull();
  });

  it('3. Renderiza variantes symbol y compact con rol accesible img y emblemas correspondientes', () => {
    const { rerender } = render(<GanaBiviLogo variant="symbol" tone="dark" size={32} />);
    const symbolImg = screen.getByRole('img', { name: 'GanaBivi' });
    expect(symbolImg).toHaveAttribute('src', '/brand/ganabivi-symbol.png');
    expect(symbolImg).toHaveAttribute('width', '32');
    expect(screen.queryByText('Gana')).not.toBeInTheDocument();

    rerender(<GanaBiviLogo variant="compact" tone="mono" size={24} />);
    const compactImg = screen.getByRole('img', { name: 'GanaBivi' });
    expect(compactImg).toHaveAttribute('src', '/brand/ganabivi-symbol-mono.png');
    expect(compactImg).toHaveAttribute('width', '24');
  });
});
