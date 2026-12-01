using FarmBovi.Api.Models;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace FarmBovi.Api.Data;

internal sealed class InvitacionPersonalRanchoConfiguration : IEntityTypeConfiguration<InvitacionPersonalRancho>
{
    public void Configure(EntityTypeBuilder<InvitacionPersonalRancho> invite)
    {
        invite.ToTable("InvitacionPersonalRancho");
        invite.HasKey(row => row.IdInvitacion);
        invite.Property(row => row.IdInvitacion).HasColumnType("char(36)").ValueGeneratedNever();
        invite.Property(row => row.IdRancho).HasColumnType("char(36)");
        invite.Property(row => row.IdEmisor).HasColumnType("char(36)");
        invite.Property(row => row.IdDestinatario).HasColumnType("char(36)");
        invite.Property(row => row.IdMembresiaPrevista).HasColumnType("char(36)");
        invite.Property(row => row.IdAceptadaPor).HasColumnType("char(36)");
        invite.Property(row => row.CorreoDestinatario).HasMaxLength(254).IsRequired();
        invite.Property(row => row.Rol).HasMaxLength(30).IsRequired();
        invite.Property(row => row.HashCodigo).HasMaxLength(64).IsRequired();
        invite.HasIndex(row => row.HashCodigo).IsUnique();
        invite.HasIndex(row => new { row.IdRancho, row.CorreoDestinatario, row.ExpiraEn });
        invite.HasOne<Rancho>().WithMany().HasForeignKey(row => row.IdRancho).OnDelete(DeleteBehavior.Restrict);
        invite.HasOne<Usuario>().WithMany().HasForeignKey(row => row.IdEmisor).OnDelete(DeleteBehavior.Restrict);
        invite.HasOne<Usuario>().WithMany().HasForeignKey(row => row.IdDestinatario).OnDelete(DeleteBehavior.Restrict);
        invite.HasOne<Usuario>().WithMany().HasForeignKey(row => row.IdAceptadaPor).OnDelete(DeleteBehavior.Restrict);
    }
}
