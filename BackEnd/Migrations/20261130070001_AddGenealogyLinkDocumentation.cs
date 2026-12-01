using FarmBovi.Api.Data;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

namespace FarmBovi.Api.Migrations;

[DbContext(typeof(FarmDbContext))]
[Migration("20261130070001_AddGenealogyLinkDocumentation")]
public sealed class AddGenealogyLinkDocumentation : Migration
{
    protected override void Up(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.AddColumn<string>("FuentePadre", "GenealogiaAnimal", "varchar(250)", maxLength: 250, nullable: true);
        migrationBuilder.AddColumn<string>("ObservacionesPadre", "GenealogiaAnimal", "varchar(500)", maxLength: 500, nullable: true);
        migrationBuilder.AddColumn<string>("FuenteMadre", "GenealogiaAnimal", "varchar(250)", maxLength: 250, nullable: true);
        migrationBuilder.AddColumn<string>("ObservacionesMadre", "GenealogiaAnimal", "varchar(500)", maxLength: 500, nullable: true);
        migrationBuilder.AddCheckConstraint("CK_GenealogiaAnimal_DocumentoPadre", "GenealogiaAnimal",
            "`IdPadre` IS NOT NULL OR (`FuentePadre` IS NULL AND `ObservacionesPadre` IS NULL)");
        migrationBuilder.AddCheckConstraint("CK_GenealogiaAnimal_DocumentoMadre", "GenealogiaAnimal",
            "`IdMadre` IS NOT NULL OR (`FuenteMadre` IS NULL AND `ObservacionesMadre` IS NULL)");
    }

    protected override void Down(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.Sql("ALTER TABLE `GenealogiaAnimal` DROP CONSTRAINT `CK_GenealogiaAnimal_DocumentoPadre`;", suppressTransaction: true);
        migrationBuilder.Sql("ALTER TABLE `GenealogiaAnimal` DROP CONSTRAINT `CK_GenealogiaAnimal_DocumentoMadre`;", suppressTransaction: true);
        migrationBuilder.DropColumn("FuentePadre", "GenealogiaAnimal");
        migrationBuilder.DropColumn("ObservacionesPadre", "GenealogiaAnimal");
        migrationBuilder.DropColumn("FuenteMadre", "GenealogiaAnimal");
        migrationBuilder.DropColumn("ObservacionesMadre", "GenealogiaAnimal");
    }
}
