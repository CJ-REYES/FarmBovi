using FarmBovi.Api.Data;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

namespace FarmBovi.Api.Migrations;

[DbContext(typeof(FarmDbContext))]
[Migration("20261129232000_ReservePurgedAnimalEarTags")]
public sealed class ReservePurgedAnimalEarTags : Migration
{
    internal const string MigrationId = "20261129232000_ReservePurgedAnimalEarTags";
    internal const string InsertTrigger = "TR_Animal_AreteReservado_Insert";
    internal const string UpdateTrigger = "TR_Animal_AreteReservado_Update";

    internal const string GuardBody = """
        BEGIN
            IF EXISTS (
                SELECT 1 FROM `AreteReservado`
                WHERE `Arete` = CONVERT(TRIM(NEW.`Arete`) USING utf8mb4) COLLATE utf8mb4_unicode_ci
                FOR UPDATE
            ) THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'EAR_TAG_RESERVED';
            END IF;
        END
        """;

    protected override void Up(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.Sql("""
            CREATE TABLE `AreteReservado` (
                `Arete` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
                PRIMARY KEY (`Arete`)
            ) ENGINE=InnoDB;
            """, suppressTransaction: true);

        migrationBuilder.Sql(CreateAnimalGuard(InsertTrigger, "INSERT"), suppressTransaction: true);
        migrationBuilder.Sql(CreateAnimalGuard(UpdateTrigger, "UPDATE"), suppressTransaction: true);
    }

    protected override void Down(MigrationBuilder migrationBuilder)
    {
        // Las reservas no deben perderse al revertir un esquema con aretes ya retirados.
        migrationBuilder.Sql("""
            CREATE TEMPORARY TABLE `ValidarReversionAreteReservado` (`Estado` int PRIMARY KEY);
            INSERT INTO `ValidarReversionAreteReservado` (`Estado`) VALUES (1);
            INSERT INTO `ValidarReversionAreteReservado` (`Estado`)
                SELECT 1 FROM `AreteReservado` LIMIT 1;
            DROP TEMPORARY TABLE `ValidarReversionAreteReservado`;
            """, suppressTransaction: true);
        migrationBuilder.Sql("DROP TRIGGER `TR_Animal_AreteReservado_Update`;", suppressTransaction: true);
        migrationBuilder.Sql("DROP TRIGGER `TR_Animal_AreteReservado_Insert`;", suppressTransaction: true);
        migrationBuilder.Sql("DROP TABLE `AreteReservado`;", suppressTransaction: true);
    }

    internal static string CreateAnimalGuard(string name, string operation) =>
        $"CREATE TRIGGER `{name}` BEFORE {operation} ON `Animal` FOR EACH ROW\n{GuardBody};";
}
