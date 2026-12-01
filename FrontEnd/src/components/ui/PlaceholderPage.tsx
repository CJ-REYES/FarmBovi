import { useNavigate } from 'react-router-dom';
import { Compass } from 'lucide-react';
import { EmptyState } from './EmptyState';

export default function PlaceholderPage({ title, module }: { title: string; module: string }) {
  const navigate = useNavigate();

  return (
    <div className="space-y-6 animate-in fade-in duration-300 h-[calc(100vh-140px)] flex flex-col">
      <header className="flex flex-col gap-1">
        <span className="text-[12px] font-bold text-brand-slate/50 uppercase tracking-widest">{module}</span>
        <h1 className="text-3xl text-brand-forest font-bold font-condensed">{title}</h1>
      </header>

      <div className="flex-1 bg-surface-white border border-border-light rounded-lg shadow-sm flex items-center justify-center p-8">
        <EmptyState
          title="Ruta no encontrada"
          message="La dirección solicitada no corresponde a una vista activa de GanaBivi. Regresa al panel principal para continuar operando tu rancho."
          icon={Compass}
          actionLabel="Volver al Panel Principal"
          onAction={() => navigate('/dashboard')}
        />
      </div>
    </div>
  );
}
