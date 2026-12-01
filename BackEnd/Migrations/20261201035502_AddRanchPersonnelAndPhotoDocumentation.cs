using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace FarmBovi.Api.Migrations
{
    /// <inheritdoc />
    public partial class AddRanchPersonnelAndPhotoDocumentation : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "CondicionesCaptura",
                table: "ArchivoMultimedia",
                type: "varchar(500)",
                maxLength: 500,
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "OrigenFechaCaptura",
                table: "ArchivoMultimedia",
                type: "varchar(10)",
                maxLength: 10,
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "VistaCaptura",
                table: "ArchivoMultimedia",
                type: "varchar(100)",
                maxLength: 100,
                nullable: true);

            migrationBuilder.CreateTable(
                name: "InvitacionPersonalRancho",
                columns: table => new
                {
                    IdInvitacion = table.Column<Guid>(type: "char(36)", nullable: false),
                    IdRancho = table.Column<Guid>(type: "char(36)", nullable: false),
                    IdEmisor = table.Column<Guid>(type: "char(36)", nullable: false),
                    IdDestinatario = table.Column<Guid>(type: "char(36)", nullable: true),
                    CorreoDestinatario = table.Column<string>(type: "varchar(254)", maxLength: 254, nullable: false),
                    Rol = table.Column<string>(type: "varchar(30)", maxLength: 30, nullable: false),
                    HashCodigo = table.Column<string>(type: "varchar(64)", maxLength: 64, nullable: false),
                    IdMembresiaPrevista = table.Column<Guid>(type: "char(36)", nullable: true),
                    VersionMembresiaPrevista = table.Column<long>(type: "bigint", nullable: true),
                    CreadaEn = table.Column<DateTime>(type: "datetime(6)", nullable: false),
                    ExpiraEn = table.Column<DateTime>(type: "datetime(6)", nullable: false),
                    CanceladaEn = table.Column<DateTime>(type: "datetime(6)", nullable: true),
                    AceptadaEn = table.Column<DateTime>(type: "datetime(6)", nullable: true),
                    IdAceptadaPor = table.Column<Guid>(type: "char(36)", nullable: true)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_InvitacionPersonalRancho", x => x.IdInvitacion);
                    table.ForeignKey(
                        name: "FK_InvitacionPersonalRancho_Rancho_IdRancho",
                        column: x => x.IdRancho,
                        principalTable: "Rancho",
                        principalColumn: "IdRancho",
                        onDelete: ReferentialAction.Restrict);
                    table.ForeignKey(
                        name: "FK_InvitacionPersonalRancho_Usuario_IdAceptadaPor",
                        column: x => x.IdAceptadaPor,
                        principalTable: "Usuario",
                        principalColumn: "IdUsuario",
                        onDelete: ReferentialAction.Restrict);
                    table.ForeignKey(
                        name: "FK_InvitacionPersonalRancho_Usuario_IdDestinatario",
                        column: x => x.IdDestinatario,
                        principalTable: "Usuario",
                        principalColumn: "IdUsuario",
                        onDelete: ReferentialAction.Restrict);
                    table.ForeignKey(
                        name: "FK_InvitacionPersonalRancho_Usuario_IdEmisor",
                        column: x => x.IdEmisor,
                        principalTable: "Usuario",
                        principalColumn: "IdUsuario",
                        onDelete: ReferentialAction.Restrict);
                })
                .Annotation("MySQL:Charset", "utf8mb4");

            migrationBuilder.CreateIndex(
                name: "IX_InvitacionPersonalRancho_HashCodigo",
                table: "InvitacionPersonalRancho",
                column: "HashCodigo",
                unique: true);

            migrationBuilder.CreateIndex(
                name: "IX_InvitacionPersonalRancho_IdAceptadaPor",
                table: "InvitacionPersonalRancho",
                column: "IdAceptadaPor");

            migrationBuilder.CreateIndex(
                name: "IX_InvitacionPersonalRancho_IdDestinatario",
                table: "InvitacionPersonalRancho",
                column: "IdDestinatario");

            migrationBuilder.CreateIndex(
                name: "IX_InvitacionPersonalRancho_IdEmisor",
                table: "InvitacionPersonalRancho",
                column: "IdEmisor");

            migrationBuilder.CreateIndex(
                name: "IX_InvitacionPersonalRancho_IdRancho_CorreoDestinatario_ExpiraEn",
                table: "InvitacionPersonalRancho",
                columns: new[] { "IdRancho", "CorreoDestinatario", "ExpiraEn" });
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "InvitacionPersonalRancho");

            migrationBuilder.DropColumn(
                name: "CondicionesCaptura",
                table: "ArchivoMultimedia");

            migrationBuilder.DropColumn(
                name: "OrigenFechaCaptura",
                table: "ArchivoMultimedia");

            migrationBuilder.DropColumn(
                name: "VistaCaptura",
                table: "ArchivoMultimedia");
        }
    }
}
