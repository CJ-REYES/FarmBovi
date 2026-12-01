using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace FarmBovi.Api.Migrations
{
    /// <inheritdoc />
    public partial class AddDeviceSessionsAndSecurityEvents : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "DispositivoUsuario",
                columns: table => new
                {
                    IdDispositivoUsuario = table.Column<Guid>(type: "char(36)", nullable: false),
                    IdUsuario = table.Column<Guid>(type: "char(36)", nullable: false),
                    IdentificadorCliente = table.Column<string>(type: "varchar(120)", maxLength: 120, nullable: false),
                    NombreDispositivo = table.Column<string>(type: "varchar(120)", maxLength: 120, nullable: false),
                    Plataforma = table.Column<string>(type: "varchar(40)", maxLength: 40, nullable: false),
                    VersionApp = table.Column<string>(type: "varchar(40)", maxLength: 40, nullable: true),
                    Estado = table.Column<string>(type: "varchar(20)", maxLength: 20, nullable: false),
                    RegistradoEnUtc = table.Column<DateTime>(type: "datetime(6)", precision: 6, nullable: false),
                    UltimaActividadUtc = table.Column<DateTime>(type: "datetime(6)", precision: 6, nullable: false),
                    RevocadoEnUtc = table.Column<DateTime>(type: "datetime(6)", precision: 6, nullable: true),
                    MotivoRevocacion = table.Column<string>(type: "varchar(200)", maxLength: 200, nullable: true)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_DispositivoUsuario", x => x.IdDispositivoUsuario);
                    table.ForeignKey(
                        name: "FK_DispositivoUsuario_Usuario_IdUsuario",
                        column: x => x.IdUsuario,
                        principalTable: "Usuario",
                        principalColumn: "IdUsuario",
                        onDelete: ReferentialAction.Restrict);
                })
                .Annotation("MySQL:Charset", "utf8mb4");

            migrationBuilder.CreateTable(
                name: "EventoSeguridadSesion",
                columns: table => new
                {
                    IdEvento = table.Column<Guid>(type: "char(36)", nullable: false),
                    IdUsuario = table.Column<Guid>(type: "char(36)", nullable: true),
                    IdSesion = table.Column<Guid>(type: "char(36)", nullable: true),
                    IdDispositivoUsuario = table.Column<Guid>(type: "char(36)", nullable: true),
                    TipoEvento = table.Column<string>(type: "varchar(64)", maxLength: 64, nullable: false),
                    Detalle = table.Column<string>(type: "varchar(500)", maxLength: 500, nullable: false),
                    IpOrigen = table.Column<string>(type: "varchar(64)", maxLength: 64, nullable: true),
                    OcurrioEnUtc = table.Column<DateTime>(type: "datetime(6)", precision: 6, nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_EventoSeguridadSesion", x => x.IdEvento);
                    table.ForeignKey(
                        name: "FK_EventoSeguridadSesion_Usuario_IdUsuario",
                        column: x => x.IdUsuario,
                        principalTable: "Usuario",
                        principalColumn: "IdUsuario",
                        onDelete: ReferentialAction.Restrict);
                })
                .Annotation("MySQL:Charset", "utf8mb4");

            migrationBuilder.CreateTable(
                name: "SesionDispositivo",
                columns: table => new
                {
                    IdSesion = table.Column<Guid>(type: "char(36)", nullable: false),
                    IdUsuario = table.Column<Guid>(type: "char(36)", nullable: false),
                    IdDispositivoUsuario = table.Column<Guid>(type: "char(36)", nullable: false),
                    FamiliaTokenId = table.Column<Guid>(type: "char(36)", nullable: false),
                    RefreshTokenHash = table.Column<string>(type: "char(64)", maxLength: 64, nullable: false),
                    Estado = table.Column<string>(type: "varchar(20)", maxLength: 20, nullable: false),
                    CreadaEnUtc = table.Column<DateTime>(type: "datetime(6)", precision: 6, nullable: false),
                    UltimaRevalidacionUtc = table.Column<DateTime>(type: "datetime(6)", precision: 6, nullable: false),
                    ExpiraEnUtc = table.Column<DateTime>(type: "datetime(6)", precision: 6, nullable: false),
                    RevocadaEnUtc = table.Column<DateTime>(type: "datetime(6)", precision: 6, nullable: true),
                    MotivoRevocacion = table.Column<string>(type: "varchar(200)", maxLength: 200, nullable: true),
                    IpOrigen = table.Column<string>(type: "varchar(64)", maxLength: 64, nullable: true),
                    UserAgent = table.Column<string>(type: "varchar(256)", maxLength: 256, nullable: true),
                    VersionRegistro = table.Column<long>(type: "bigint", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_SesionDispositivo", x => x.IdSesion);
                    table.ForeignKey(
                        name: "FK_SesionDispositivo_DispositivoUsuario_IdDispositivoUsuario",
                        column: x => x.IdDispositivoUsuario,
                        principalTable: "DispositivoUsuario",
                        principalColumn: "IdDispositivoUsuario",
                        onDelete: ReferentialAction.Restrict);
                    table.ForeignKey(
                        name: "FK_SesionDispositivo_Usuario_IdUsuario",
                        column: x => x.IdUsuario,
                        principalTable: "Usuario",
                        principalColumn: "IdUsuario",
                        onDelete: ReferentialAction.Restrict);
                })
                .Annotation("MySQL:Charset", "utf8mb4");

            migrationBuilder.CreateTable(
                name: "TokenRenovacionHistorial",
                columns: table => new
                {
                    IdHistorial = table.Column<Guid>(type: "char(36)", nullable: false),
                    IdSesion = table.Column<Guid>(type: "char(36)", nullable: false),
                    IdUsuario = table.Column<Guid>(type: "char(36)", nullable: false),
                    FamiliaTokenId = table.Column<Guid>(type: "char(36)", nullable: false),
                    TokenHash = table.Column<string>(type: "char(64)", maxLength: 64, nullable: false),
                    ConsumidoEnUtc = table.Column<DateTime>(type: "datetime(6)", precision: 6, nullable: false),
                    ExpiraEnUtc = table.Column<DateTime>(type: "datetime(6)", precision: 6, nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_TokenRenovacionHistorial", x => x.IdHistorial);
                    table.ForeignKey(
                        name: "FK_TokenRenovacionHistorial_SesionDispositivo_IdSesion",
                        column: x => x.IdSesion,
                        principalTable: "SesionDispositivo",
                        principalColumn: "IdSesion",
                        onDelete: ReferentialAction.Restrict);
                    table.ForeignKey(
                        name: "FK_TokenRenovacionHistorial_Usuario_IdUsuario",
                        column: x => x.IdUsuario,
                        principalTable: "Usuario",
                        principalColumn: "IdUsuario",
                        onDelete: ReferentialAction.Restrict);
                })
                .Annotation("MySQL:Charset", "utf8mb4");

            migrationBuilder.CreateIndex(
                name: "IX_DispositivoUsuario_IdUsuario_Estado",
                table: "DispositivoUsuario",
                columns: new[] { "IdUsuario", "Estado" });

            migrationBuilder.CreateIndex(
                name: "IX_DispositivoUsuario_IdUsuario_IdentificadorCliente",
                table: "DispositivoUsuario",
                columns: new[] { "IdUsuario", "IdentificadorCliente" },
                unique: true);

            migrationBuilder.CreateIndex(
                name: "IX_EventoSeguridadSesion_IdSesion",
                table: "EventoSeguridadSesion",
                column: "IdSesion");

            migrationBuilder.CreateIndex(
                name: "IX_EventoSeguridadSesion_IdUsuario_OcurrioEnUtc",
                table: "EventoSeguridadSesion",
                columns: new[] { "IdUsuario", "OcurrioEnUtc" });

            migrationBuilder.CreateIndex(
                name: "IX_EventoSeguridadSesion_TipoEvento_OcurrioEnUtc",
                table: "EventoSeguridadSesion",
                columns: new[] { "TipoEvento", "OcurrioEnUtc" });

            migrationBuilder.CreateIndex(
                name: "IX_SesionDispositivo_FamiliaTokenId",
                table: "SesionDispositivo",
                column: "FamiliaTokenId");

            migrationBuilder.CreateIndex(
                name: "IX_SesionDispositivo_IdDispositivoUsuario_Estado",
                table: "SesionDispositivo",
                columns: new[] { "IdDispositivoUsuario", "Estado" });

            migrationBuilder.CreateIndex(
                name: "IX_SesionDispositivo_IdUsuario_Estado",
                table: "SesionDispositivo",
                columns: new[] { "IdUsuario", "Estado" });

            migrationBuilder.CreateIndex(
                name: "IX_SesionDispositivo_RefreshTokenHash",
                table: "SesionDispositivo",
                column: "RefreshTokenHash",
                unique: true);

            migrationBuilder.CreateIndex(
                name: "IX_TokenRenovacionHistorial_FamiliaTokenId",
                table: "TokenRenovacionHistorial",
                column: "FamiliaTokenId");

            migrationBuilder.CreateIndex(
                name: "IX_TokenRenovacionHistorial_IdSesion",
                table: "TokenRenovacionHistorial",
                column: "IdSesion");

            migrationBuilder.CreateIndex(
                name: "IX_TokenRenovacionHistorial_IdUsuario",
                table: "TokenRenovacionHistorial",
                column: "IdUsuario");

            migrationBuilder.CreateIndex(
                name: "IX_TokenRenovacionHistorial_TokenHash",
                table: "TokenRenovacionHistorial",
                column: "TokenHash",
                unique: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "EventoSeguridadSesion");

            migrationBuilder.DropTable(
                name: "TokenRenovacionHistorial");

            migrationBuilder.DropTable(
                name: "SesionDispositivo");

            migrationBuilder.DropTable(
                name: "DispositivoUsuario");
        }
    }
}
