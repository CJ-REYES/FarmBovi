## Descripción del cambio

<!-- Describe brevemente el objetivo del Pull Request y el problema que resuelve -->

## Checklist de Quality Gates Obligatorios

- [ ] `npm --prefix FrontEnd run typecheck` (`tsc -b`) sin errores
- [ ] `npm --prefix FrontEnd run lint` (`eslint . --max-warnings=0`) sin errores ni advertencias
- [ ] `npm --prefix FrontEnd run test:ci` y `npm --prefix FrontEnd run build` (PWA completa)
- [ ] `dotnet build FarmBovi.sln --configuration Release -warnaserror` sin advertencias ni errores
- [ ] Pruebas backend xUnit + integración MySQL/MariaDB (`FARMBOVI_REQUIRE_REAL_DB=true`) en verde
- [ ] Sin cambios pendientes de modelo en EF Core (`dotnet ef migrations has-pending-model-changes`)
- [ ] Contratos API / Sync validados y alineados entre Backend y Frontend
- [ ] Sin secretos, contraseñas ni archivos `.env` / `appsettings.Production.json` expuestos en el repositorio
