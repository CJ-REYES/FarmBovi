using FarmBovi.Api.Data;
using FarmBovi.Api.Models;
using FarmBovi.Api.Services;
using Microsoft.EntityFrameworkCore;

internal sealed class DemoWriter(FarmDbContext db, DemoPlan plan, DemoMedia media, CancellationToken ct)
{
    private const string Synthetic = "Registro sintético para pruebas de GanaBivi.";
    private const string Active = "Activo";
    private static readonly string[] UserNames =
    [
        "Elena Montalvo", "Mateo Canto", "Lucía Cervera", "Álvaro Tzuc", "Inés Rosado",
        "Bruno Dzul", "Emilia Salgado", "Julián Canché", "Nadia Uc", "Damián Baeza",
        "Clara Villalobos", "Gael Moreno", "Renata Cocom", "Tomás Solís", "Violeta Herrera"
    ];
    private static readonly string[] RanchNames =
    [
        "El Encinal del Sur", "La Esperanza del Río", "Los Cedros del Poniente", "Santa Lucía del Valle",
        "El Roble de la Sierra", "Valle Verde Alto", "El Palmar de Oriente", "Las Ceibas del Llano",
        "La Cañada Clara", "El Naranjal del Este", "Los Arrayanes de la Laguna", "La Encina Dorada",
        "Tres Manantiales", "El Mirador de la Sabana", "Las Brisas del Monte", "La Ceiba del Arroyo",
        "La Loma Serena", "Rincón del Guayacán", "El Pochote del Valle", "Las Palmas del Camino",
        "Los Sauces del Bajo", "La Vereda de los Algarrobos", "La Cumbre del Potrero", "Paso de las Garzas",
        "El Guayabo del Llano", "Horizonte de la Meseta", "Estero Claro", "La Hondonada Verde",
        "Agua de la Sabana", "Sendero del Chicozapote"
    ];
    private static readonly string[] Regions =
        ["Campeche", "Tabasco", "Chiapas", "Veracruz", "Yucatán", "Quintana Roo"];
    private static readonly string[] LotNames = ["Desarrollo", "Producción", "Cría"];
    private static readonly string[] PastureNames = ["Potrero del Norte", "Potrero del Arroyo", "Potrero de la Ceiba"];
    private static readonly string[] Breeds =
        ["Brahman", "Nelore", "Gyr", "Simmental", "Angus", "Charolais", "Beefmaster", "Criollo", "Cruza"];
    private readonly FarmDomainValidationService domain = new(db);
    private readonly RanchAccessService access = new(db);

    internal async Task Write()
    {
        media.PrepareStaging();
        var credentials = plan.Credentials(create: true);
        for (var userIndex = 0; userIndex < DemoPlan.Users; userIndex++)
        {
            var user = new Usuario
            {
                IdUsuario = plan.Id("user", userIndex),
                Correo = credentials[userIndex].Correo,
                Nombre = UserNames[userIndex],
                Estado = Active,
                CreadoEn = plan.Day(-750)
            };
            user.Contrasena = plan.HashPassword(user, credentials[userIndex]);
            db.Usuarios.Add(user);
            await Flush();
            for (var slot = 0; slot < DemoPlan.RanchesPerUser; slot++)
            {
                var ranchIndex = userIndex * DemoPlan.RanchesPerUser + slot;
                await WriteRanch(user, ranchIndex);
                Console.WriteLine($"Procesado rancho {ranchIndex + 1}/{RanchNames.Length} dentro de la transacción.");
            }
        }
        media.PrepareStaging();
    }

    private async Task WriteRanch(Usuario owner, int ranchIndex)
    {
        var ownerId = owner.IdUsuario;
        var ranch = plan.Id("ranch", ranchIndex);
        db.Ranchos.Add(new Rancho
        {
            IdRancho = ranch, Nombre = $"Rancho {RanchNames[ranchIndex]}",
            UbicacionGeneral = $"{Regions[ranchIndex % Regions.Length]}, México (ubicación ficticia)",
            Estado = Active, IdAutor = ownerId, CreadoEn = plan.Day(-730)
        });
        db.UsuarioRanchos.Add(new UsuarioRancho
        {
            IdUsuarioRancho = plan.Id("membership", ranchIndex), IdUsuario = ownerId, IdRancho = ranch,
            Rol = "Admin", Estado = Active, FechaAlta = plan.Day(-730)
        });
        var lots = LotNames.Select((name, slot) => new Lote
        {
            IdLote = plan.Id("lot", ranchIndex, slot), IdRancho = ranch, Nombre = name,
            Estado = Active, IdAutor = ownerId, CreadoEn = plan.Day(-720)
        }).ToArray();
        var pastures = PastureNames.Select((name, slot) => new Potrero
        {
            IdPotrero = plan.Id("pasture", ranchIndex, slot), IdRancho = ranch, Nombre = name,
            Ubicacion = $"Sector {slot + 1} (demostración)", Estado = Active, IdAutor = ownerId, CreadoEn = plan.Day(-720)
        }).ToArray();
        db.AddRange(lots);
        db.AddRange(pastures);
        await Flush();
        DemoConfig.Require(await access.CanWriteAsync(ownerId, ranch, ct),
            "El usuario de demostración carece de autorización efectiva sobre su rancho.");

        var cattle = new List<DemoAnimal>(DemoPlan.CattlePerRanch);
        for (var lotSlot = 0; lotSlot < lots.Length; lotSlot++)
        {
            for (var i = 0; i < DemoPlan.LotSizes[lotSlot]; i++)
            {
                var animal = BuildAnimal(ownerId, ranch, ranchIndex, cattle.Count, lotSlot, lots, pastures);
                Require(await domain.ValidateAnimalAsync(animal.Entity, ct));
                db.Animales.Add(animal.Entity);
                AnimalTraceability.StageEntry(db, animal.Entity, ownerId, animal.Entity.FechaIngreso);
                cattle.Add(animal);
                // Los primeros diez animales son adultos sin parentesco y estarán disponibles
                // cuando se validen los nacimientos vinculados del siguiente lote de escritura.
                if (cattle.Count == 10) await FlushMovements(cattle);
            }
            await FlushMovements(cattle);
        }

        foreach (var batch in cattle.Chunk(25))
        {
            await ApplyMoves(batch, ownerId);
            await WriteHistory(batch, owner);
        }
        await WriteFeeding(lots, ranchIndex, ownerId);
        await WriteReproduction(cattle, ownerId);
    }

    private DemoAnimal BuildAnimal(Guid owner, Guid ranch, int ranchIndex, int offset, int lotSlot, Lote[] lots, Potrero[] pastures)
    {
        var ranchStart = ranchIndex * DemoPlan.CattlePerRanch;
        var index = ranchStart + offset;
        var adult = offset < 10;
        var documentedBirth = offset is >= 10 and < 16;
        var birth = adult ? plan.Day(-2050 + offset * 17) : documentedBirth
            ? plan.Day(-180 - offset)
            : plan.Day(-370 - plan.Variant(index, 1, 1700));
        var entry = adult ? plan.Day(-570) : documentedBirth ? birth : plan.Day(-160 - plan.Variant(index, 2, 100));
        var sex = offset == 0 ? "Macho" : adult ? "Hembra" :
            plan.Variant(index, 3, lotSlot == 2 ? 6 : 3) == 0 ? "Macho" : "Hembra";
        var father = documentedBirth && offset % 3 != 2 ? plan.Id("animal", ranchStart) : (Guid?)null;
        var mother = documentedBirth && offset % 3 != 1 ? plan.Id("animal", ranchStart + offset - 9) : (Guid?)null;
        var lot = lots[lotSlot].IdLote;
        var pastureSlot = plan.Variant(index, 4, pastures.Length);
        var pasture = pastures[pastureSlot].IdPotrero;
        var animal = new Animal
        {
            IdAnimal = plan.Id("animal", index), IdRancho = ranch, IdAutor = owner,
            IdLote = offset % 5 == 0 ? lots[(lotSlot + 1) % lots.Length].IdLote : lot,
            IdPotrero = offset % 4 == 0 ? pastures[(pastureSlot + 1) % pastures.Length].IdPotrero : pasture,
            Arete = DemoPlan.EarTag(index), Raza = Breeds[plan.Variant(index, 5, Breeds.Length)], Sexo = sex,
            FechaIngreso = entry, FechaNacimiento = birth, CreadoEn = entry, Estado = Active,
            Observaciones = $"{Synthetic} Capa {new[] { "clara", "oscura", "manchada" }[index % 3]}."
        };
        if (documentedBirth)
        {
            animal.Procedencia = nameof(ProcedenciaAnimal.NACIDO);
            animal.ProcedenciaDetalle = new ProcedenciaDetalleDto
            {
                TipoNacimiento = nameof(TipoNacimientoAnimal.Natural), IdPadre = father, IdMadre = mother,
                ReferenciaPadre = father.HasValue ? "Registro reproductivo sintético del padre" : null,
                ReferenciaMadre = mother.HasValue ? "Libro de partos sintético de la madre" : null
            };
        }
        else if (index % 4 == 0)
        {
            animal.Procedencia = nameof(ProcedenciaAnimal.DONADO);
            animal.ProcedenciaDetalle = new ProcedenciaDetalleDto { FechaRecepcion = entry, Donante = "Cooperativa ficticia del Sureste" };
        }
        else
        {
            animal.Procedencia = nameof(ProcedenciaAnimal.COMPRADO);
            animal.ProcedenciaDetalle = new ProcedenciaDetalleDto
            {
                FechaCompra = entry, Proveedor = "Subasta ficticia regional", DocumentoReferencia = $"DEMO-{animal.Arete}"
            };
        }
        return new(animal, index, lot, pasture, father, mother);
    }

    private async Task ApplyMoves(DemoAnimal[] animals, Guid actor)
    {
        foreach (var item in animals)
        {
            var animal = item.Entity;
            if (animal.IdLote == item.FinalLot && animal.IdPotrero == item.FinalPasture) continue;
            db.Animales.Attach(animal);
            var previous = AnimalTraceability.Position.From(animal);
            animal.IdLote = item.FinalLot;
            animal.IdPotrero = item.FinalPasture;
            Require(await domain.ValidateAnimalAsync(animal, ct));
            var effective = plan.Day(-65).AddHours(12);
            Require(await AnimalTraceability.StageUpdateAsync(db, animal, previous, actor, effective, ct));
            animal.VersionRegistro++;
        }
        await FlushMovements(animals);
    }

    private async Task WriteHistory(DemoAnimal[] animals, Usuario owner)
    {
        foreach (var item in animals)
        {
            var animal = item.Entity;
            var weights = 3 + plan.Variant(item.Index, 6, 4);
            var ageAtEntry = (animal.FechaIngreso - animal.FechaNacimiento!.Value).TotalDays;
            var startingWeight = Math.Clamp(75 + (int)(ageAtEntry * 0.25), 75, 535) + plan.Variant(item.Index, 7, 28);
            for (var i = 0; i < weights; i++)
            {
                decimal weight = startingWeight + i * (5 + plan.Variant(item.Index, 8, 10)) + (item.Index % 10) / 10m;
                Require(FarmDomainValidationService.ValidatePesaje(weight));
                var date = plan.Day(-135 + i * 22).AddHours(14);
                db.Pesajes.Add(new Pesaje
                {
                    IdPesaje = plan.Id("weight", item.Index, i), IdAnimal = animal.IdAnimal, IdAutor = owner.IdUsuario,
                    Fecha = date, CreadoEn = date, PesoRealKg = weight, OrigenPesaje = Pesaje.OrigenManual,
                    FuenteBascula = "Báscula de campo simulada", Responsable = owner.Nombre, Observaciones = Synthetic
                });
            }

            var health = BuildHealth(item, owner);
            Require(await domain.ValidateEventoSanitarioAsync(health, ct));
            db.EventosSanitarios.Add(health);
            var photoId = plan.Id("media", item.Index);
            var picture = await media.Write(animal.IdRancho, animal.IdAnimal, photoId, ct);
            var capture = plan.Day(-8).AddHours(11);
            db.ArchivosMultimedia.Add(new ArchivoMultimedia
            {
                IdArchivo = photoId, IdAnimal = animal.IdAnimal, IdEntidadRelacionada = animal.IdAnimal,
                IdRancho = animal.IdRancho, IdAutor = owner.IdUsuario, Tipo = "FotoPerfil",
                NombreArchivo = picture.Name, MimeType = picture.Mime, Extension = ".png",
                TamanoBytes = picture.Length, ChecksumSha256 = picture.Checksum, RutaArchivo = picture.Key,
                FechaCaptura = capture, FechaCarga = capture, CreadoEn = capture,
                OrigenFechaCaptura = "manual", VistaCaptura = "Ilustración lateral",
                CondicionesCaptura = "Ilustración genérica de demostración; el archivo no representa al animal."
            });

            if (item.Index % 10 == 0)
                await AddFeed(plan.Id("individual-feed", item.Index), owner.IdUsuario,
                    animal.IdAnimal, null, "Complemento registrado", 2.5m, "kg", -55, -42);
        }
        await Flush();

        foreach (var item in animals.Where(item => item.Index % 12 == 0))
        {
            var treatment = new Tratamiento
            {
                IdTratamiento = plan.Id("treatment", item.Index), IdEventoSanitario = plan.Id("health", item.Index),
                Producto = "Ficha simulada sin principio activo", Dosis = 1, UnidadDosis = "registro de prueba",
                Frecuencia = "Captura de demostración", Responsable = owner.Nombre, Estado = "Completado",
                FechaInicio = plan.Day(-48), FechaFin = plan.Day(-47), CreadoEn = plan.Day(-48),
                IdAutor = owner.IdUsuario
            };
            Require(await domain.ValidateTratamientoAsync(treatment, ct));
            db.Tratamientos.Add(treatment);
        }
        await Flush();

        foreach (var item in animals.Where(item => item.Index % 5 == 0 || item.Index % 12 == 0))
        {
            var animal = item.Entity;
            var state = item.Index / 5 % 4;
            var completed = state == 3;
            var treatmentId = item.Index % 12 == 0 ? plan.Id("treatment", item.Index) : (Guid?)null;
            var alert = new Recordatorio
            {
                IdRecordatorio = plan.Id("alert", item.Index), IdRancho = animal.IdRancho, IdAnimal = animal.IdAnimal,
                IdTratamiento = treatmentId, IdResponsable = owner.IdUsuario, IdAutor = owner.IdUsuario,
                Tipo = treatmentId.HasValue ? "Tratamiento" : animal.Sexo == "Hembra" && state == 2
                    ? "Seguimiento reproductivo" : state == 1 ? "Manejo" : "Revisión sanitaria",
                Descripcion = "Seguimiento de expediente de demostración",
                Estado = completed ? "Completado" : "Pendiente",
                FechaProgramada = plan.Day(state switch { 0 => -5, 1 => 2, 2 => 18, _ => -9 }).AddHours(14),
                FechaCompletado = completed ? plan.Day(-8) : null, CreadoEn = plan.Day(-35)
            };
            Require(await domain.ValidateRecordatorioAsync(alert, ct));
            db.Recordatorios.Add(alert);
        }
        await Flush();
    }

    private EventoSanitario BuildHealth(DemoAnimal item, Usuario owner)
    {
        var documented = item.Index % 33 == 0;
        var date = plan.Day(-52);
        return new EventoSanitario
        {
            IdEventoSanitario = plan.Id("health", item.Index), IdAnimal = item.Entity.IdAnimal,
            IdAutor = owner.IdUsuario, Responsable = owner.Nombre, Fecha = date, CreadoEn = date,
            Tipo = documented ? "Seguimiento documentado" : (item.Index % 5) switch
            {
                1 => "Vacunación", 2 => "Desparasitación", 3 => "Observación de campo", _ => "Revisión"
            },
            Sintomas = item.Index % 5 == 3 ? "Observación sintética de condición general" : null,
            Diagnostico = documented ? "Conclusión ficticia de control documental" : null,
            ProfesionalDiagnostico = documented ? "Profesional simulado - ficha DEMO" : null,
            Observaciones = Synthetic
        };
    }

    private async Task WriteFeeding(Lote[] lots, int ranchIndex, Guid owner)
    {
        foreach (var (lot, slot) in lots.Select((lot, slot) => (lot, slot)))
        {
            await AddFeed(plan.Id("feed", ranchIndex * lots.Length + slot, 0), owner, null, lot.IdLote,
                "Forraje de pastoreo", DemoPlan.LotSizes[slot] * 6, "kg", -132, -84);
            await AddFeed(plan.Id("feed", ranchIndex * lots.Length + slot, 1), owner, null, lot.IdLote,
                "Ensilado de maíz", DemoPlan.LotSizes[slot] * 7, "kg", -83, -31);
            await AddFeed(plan.Id("feed", ranchIndex * lots.Length + slot, 2), owner, null, lot.IdLote,
                "Suplemento líquido", DemoPlan.LotSizes[slot] * 0.5m, "l", -30, -1);
        }
        await Flush();
    }

    private async Task AddFeed(Guid id, Guid owner, Guid? animal, Guid? lot, string feed,
        decimal quantity, string unit, int from, int to)
    {
        var start = plan.Day(from);
        var end = plan.Day(to);
        Require(await domain.ValidateAlimentacionAsync(animal, lot, quantity, start, end, ct));
        db.Alimentaciones.Add(new Alimentacion
        {
            IdAlimentacion = id, IdAutor = owner, IdAnimal = animal, IdLote = lot, Alimento = feed,
            Racion = lot.HasValue ? "Ración colectiva por día" : "Ración individual por día",
            Cantidad = quantity, Unidad = unit, Frecuencia = "Diaria", Inicio = start, Fin = end,
            CreadoEn = start, CambioDieta = $"Cambio de dieta de demostración: {feed.ToLowerInvariant()}."
        });
    }

    private async Task WriteReproduction(List<DemoAnimal> cattle, Guid owner)
    {
        var genealogy = new GenealogiaService(db, access);
        foreach (var item in cattle.Where(item => item.Father.HasValue || item.Mother.HasValue))
        {
            var id = item.Entity.IdAnimal;
            var validation = await genealogy.ValidateParentescoAsync(id, item.Father, item.Mother, owner, ct);
            Require(validation.Error);
            var fatherSource = item.Father.HasValue ? "Bitácora ficticia de sementales" : null;
            var motherSource = item.Mother.HasValue ? "Libro ficticio de nacimientos" : null;
            Require(GenealogiaService.ValidateDocument(item.Father, fatherSource, null, "padre"));
            Require(GenealogiaService.ValidateDocument(item.Mother, motherSource, null, "madre"));
            db.GenealogiasAnimales.Add(new GenealogiaAnimal
            {
                IdGenealogia = plan.Id("genealogy", item.Index), IdAnimal = id,
                IdPadre = item.Father, IdMadre = item.Mother, FuentePadre = fatherSource, FuenteMadre = motherSource,
                IdAutor = owner, Observaciones = Synthetic, CreadoEn = item.Entity.FechaIngreso
            });

            if (item.Mother is not { } mother) continue;
            var birth = item.Entity.FechaNacimiento!.Value;
            await AddReproductiveEvent(item, owner, mother, 0, "Monta natural", birth.AddDays(-283), "Servicio registrado");
            await AddReproductiveEvent(item, owner, mother, 1, "Confirmación de gestación", birth.AddDays(-230), "Gestación documentada");
            await AddReproductiveEvent(item, owner, mother, 2, "Parto", birth, $"Cría de demostración {item.Entity.Arete}");
        }
        await Flush();
    }

    private async Task AddReproductiveEvent(DemoAnimal item, Guid owner, Guid mother, int sequence, string type, DateTime date, string result)
    {
        var reproduction = new EventoReproductivo
        {
            IdEventoReproductivo = plan.Id("reproduction", item.Index, sequence), IdAnimal = mother,
            IdSemental = item.Father, Tipo = type, Fecha = date, Resultado = result, IdAutor = owner,
            Observaciones = Synthetic, CreadoEn = date
        };
        Require(await domain.ValidateEventoReproductivoAsync(reproduction, null, ct));
        db.EventosReproductivos.Add(reproduction);
    }

    private async Task FlushMovements(IEnumerable<DemoAnimal> animals)
    {
        var indices = animals.ToDictionary(animal => animal.Entity.IdAnimal, animal => animal.Index);
        foreach (var change in db.ChangeTracker.Entries<MovimientoAnimal>().Where(e => e.State == EntityState.Added).ToArray())
        {
            var movement = change.Entity;
            change.State = EntityState.Detached;
            movement.IdMovimiento = plan.Id("movement-" + movement.Tipo, indices[movement.IdAnimal]);
            db.MovimientosAnimales.Add(movement);
        }
        await Flush();
    }

    private async Task Flush()
    {
        await db.SaveChangesAsync(ct);
        db.ChangeTracker.Clear();
    }

    private static void Require(string? error)
    {
        if (error is not null) throw new DemoException(error);
    }

    private sealed record DemoAnimal(Animal Entity, int Index, Guid FinalLot, Guid FinalPasture, Guid? Father, Guid? Mother);
}
