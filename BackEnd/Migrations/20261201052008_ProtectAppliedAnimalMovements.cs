using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace FarmBovi.Api.Migrations
{
    /// <inheritdoc />
    public partial class ProtectAppliedAnimalMovements : Migration
    {
        internal const string MigrationId = "20261201052008_ProtectAppliedAnimalMovements";

        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<bool>(
                name: "EsTransicionAplicada",
                table: "MovimientoAnimal",
                type: "tinyint(1)",
                nullable: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(
                name: "EsTransicionAplicada",
                table: "MovimientoAnimal");
        }
    }
}
