using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace FarmBovi.Api.Migrations
{
    /// <inheritdoc />
    public partial class SeparatePasturesFromLots : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<Guid>(
                name: "IdPotreroDestino",
                table: "MovimientoAnimal",
                type: "char(36)",
                nullable: true);

            migrationBuilder.AddColumn<Guid>(
                name: "IdPotreroOrigen",
                table: "MovimientoAnimal",
                type: "char(36)",
                nullable: true);

            migrationBuilder.AddColumn<Guid>(
                name: "IdPotrero",
                table: "Animal",
                type: "char(36)",
                nullable: true);

            migrationBuilder.CreateTable(
                name: "Potrero",
                columns: table => new
                {
                    IdPotrero = table.Column<Guid>(type: "char(36)", nullable: false),
                    IdRancho = table.Column<Guid>(type: "char(36)", nullable: false),
                    Nombre = table.Column<string>(type: "varchar(120)", maxLength: 120, nullable: false),
                    Ubicacion = table.Column<string>(type: "varchar(250)", maxLength: 250, nullable: true),
                    Estado = table.Column<string>(type: "varchar(20)", maxLength: 20, nullable: false),
                    IdAutor = table.Column<Guid>(type: "char(36)", nullable: false),
                    CreadoEn = table.Column<DateTime>(type: "datetime(6)", nullable: false),
                    ActualizadoEn = table.Column<DateTime>(type: "datetime(6)", precision: 6, nullable: false),
                    VersionRegistro = table.Column<long>(type: "bigint", nullable: false),
                    EliminadoEn = table.Column<DateTime>(type: "datetime(6)", nullable: true)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_Potrero", x => x.IdPotrero);
                    table.UniqueConstraint("AK_Potrero_IdRancho_IdPotrero", x => new { x.IdRancho, x.IdPotrero });
                    table.CheckConstraint("CK_Potrero_VersionRegistro_Positiva", "`VersionRegistro` >= 1");
                    table.ForeignKey(
                        name: "FK_Potrero_Rancho_IdRancho",
                        column: x => x.IdRancho,
                        principalTable: "Rancho",
                        principalColumn: "IdRancho",
                        onDelete: ReferentialAction.Restrict);
                    table.ForeignKey(
                        name: "FK_Potrero_Usuario_IdAutor",
                        column: x => x.IdAutor,
                        principalTable: "Usuario",
                        principalColumn: "IdUsuario",
                        onDelete: ReferentialAction.Restrict);
                })
                .Annotation("MySQL:Charset", "utf8mb4");

            migrationBuilder.CreateIndex(
                name: "IX_MovimientoAnimal_IdPotreroDestino",
                table: "MovimientoAnimal",
                column: "IdPotreroDestino");

            migrationBuilder.CreateIndex(
                name: "IX_MovimientoAnimal_IdPotreroOrigen",
                table: "MovimientoAnimal",
                column: "IdPotreroOrigen");

            migrationBuilder.CreateIndex(
                name: "IX_Animal_IdRancho_IdPotrero",
                table: "Animal",
                columns: new[] { "IdRancho", "IdPotrero" });

            migrationBuilder.CreateIndex(
                name: "IX_Potrero_IdAutor",
                table: "Potrero",
                column: "IdAutor");

            migrationBuilder.CreateIndex(
                name: "IX_Potrero_IdRancho_Nombre",
                table: "Potrero",
                columns: new[] { "IdRancho", "Nombre" },
                unique: true);

            migrationBuilder.AddForeignKey(
                name: "FK_Animal_Potrero_IdRancho_IdPotrero",
                table: "Animal",
                columns: new[] { "IdRancho", "IdPotrero" },
                principalTable: "Potrero",
                principalColumns: new[] { "IdRancho", "IdPotrero" },
                onDelete: ReferentialAction.Restrict);

            migrationBuilder.AddForeignKey(
                name: "FK_MovimientoAnimal_Potrero_IdPotreroDestino",
                table: "MovimientoAnimal",
                column: "IdPotreroDestino",
                principalTable: "Potrero",
                principalColumn: "IdPotrero",
                onDelete: ReferentialAction.Restrict);

            migrationBuilder.AddForeignKey(
                name: "FK_MovimientoAnimal_Potrero_IdPotreroOrigen",
                table: "MovimientoAnimal",
                column: "IdPotreroOrigen",
                principalTable: "Potrero",
                principalColumn: "IdPotrero",
                onDelete: ReferentialAction.Restrict);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropForeignKey(
                name: "FK_Animal_Potrero_IdRancho_IdPotrero",
                table: "Animal");

            migrationBuilder.DropForeignKey(
                name: "FK_MovimientoAnimal_Potrero_IdPotreroDestino",
                table: "MovimientoAnimal");

            migrationBuilder.DropForeignKey(
                name: "FK_MovimientoAnimal_Potrero_IdPotreroOrigen",
                table: "MovimientoAnimal");

            migrationBuilder.DropTable(
                name: "Potrero");

            migrationBuilder.DropIndex(
                name: "IX_MovimientoAnimal_IdPotreroDestino",
                table: "MovimientoAnimal");

            migrationBuilder.DropIndex(
                name: "IX_MovimientoAnimal_IdPotreroOrigen",
                table: "MovimientoAnimal");

            migrationBuilder.DropIndex(
                name: "IX_Animal_IdRancho_IdPotrero",
                table: "Animal");

            migrationBuilder.DropColumn(
                name: "IdPotreroDestino",
                table: "MovimientoAnimal");

            migrationBuilder.DropColumn(
                name: "IdPotreroOrigen",
                table: "MovimientoAnimal");

            migrationBuilder.DropColumn(
                name: "IdPotrero",
                table: "Animal");
        }
    }
}
