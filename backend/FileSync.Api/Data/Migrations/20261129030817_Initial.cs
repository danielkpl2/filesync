using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace FileSync.Api.Data.Migrations
{
    /// <inheritdoc />
    public partial class Initial : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "Devices",
                columns: table => new
                {
                    Id = table.Column<string>(type: "TEXT", maxLength: 64, nullable: false),
                    Name = table.Column<string>(type: "TEXT", nullable: false),
                    Platform = table.Column<string>(type: "TEXT", nullable: false),
                    AppVersion = table.Column<string>(type: "TEXT", nullable: false),
                    SyncMode = table.Column<string>(type: "TEXT", nullable: false),
                    ConnectivityPolicy = table.Column<string>(type: "TEXT", nullable: false),
                    CreatedAt = table.Column<DateTime>(type: "TEXT", nullable: false),
                    LastSeenAt = table.Column<DateTime>(type: "TEXT", nullable: false),
                    LastManifestAt = table.Column<DateTime>(type: "TEXT", nullable: true),
                    LastManifestScanId = table.Column<string>(type: "TEXT", nullable: true),
                    DeviceTokenHash = table.Column<string>(type: "TEXT", nullable: false),
                    TokenIssuedAt = table.Column<DateTime>(type: "TEXT", nullable: false),
                    TokenGeneration = table.Column<int>(type: "INTEGER", nullable: false),
                    RevokedAt = table.Column<DateTime>(type: "TEXT", nullable: true)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_Devices", x => x.Id);
                });

            migrationBuilder.CreateTable(
                name: "DeviceFiles",
                columns: table => new
                {
                    DeviceId = table.Column<string>(type: "TEXT", nullable: false),
                    Id = table.Column<string>(type: "TEXT", maxLength: 64, nullable: false),
                    RelativePath = table.Column<string>(type: "TEXT", nullable: false),
                    Filename = table.Column<string>(type: "TEXT", nullable: false),
                    SizeBytes = table.Column<long>(type: "INTEGER", nullable: false),
                    MimeType = table.Column<string>(type: "TEXT", nullable: false),
                    ModifiedAt = table.Column<DateTime>(type: "TEXT", nullable: true),
                    ChecksumSha256 = table.Column<string>(type: "TEXT", nullable: true),
                    IsPresentOnDevice = table.Column<bool>(type: "INTEGER", nullable: false),
                    DeviceStatus = table.Column<string>(type: "TEXT", nullable: false),
                    LastReportedAt = table.Column<DateTime>(type: "TEXT", nullable: false),
                    LastSeenScanId = table.Column<string>(type: "TEXT", nullable: true),
                    LastError = table.Column<string>(type: "TEXT", nullable: true),
                    CloudObjectKey = table.Column<string>(type: "TEXT", nullable: true),
                    CloudObjectVersionId = table.Column<string>(type: "TEXT", nullable: true),
                    CloudVerifiedAt = table.Column<DateTime>(type: "TEXT", nullable: true),
                    DeletedOnDeviceAt = table.Column<DateTime>(type: "TEXT", nullable: true),
                    CloudDeletedAt = table.Column<DateTime>(type: "TEXT", nullable: true)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_DeviceFiles", x => new { x.DeviceId, x.Id });
                    table.ForeignKey(
                        name: "FK_DeviceFiles_Devices_DeviceId",
                        column: x => x.DeviceId,
                        principalTable: "Devices",
                        principalColumn: "Id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateTable(
                name: "UploadJobs",
                columns: table => new
                {
                    Id = table.Column<string>(type: "TEXT", nullable: false),
                    DeviceId = table.Column<string>(type: "TEXT", nullable: false),
                    DeviceFileId = table.Column<string>(type: "TEXT", nullable: false),
                    Bucket = table.Column<string>(type: "TEXT", nullable: false),
                    ObjectKey = table.Column<string>(type: "TEXT", nullable: false),
                    SizeBytes = table.Column<long>(type: "INTEGER", nullable: false),
                    MimeType = table.Column<string>(type: "TEXT", nullable: false),
                    ChecksumSha256 = table.Column<string>(type: "TEXT", nullable: true),
                    Status = table.Column<string>(type: "TEXT", nullable: false),
                    S3UploadId = table.Column<string>(type: "TEXT", nullable: true),
                    PartSizeBytes = table.Column<int>(type: "INTEGER", nullable: true),
                    PartCount = table.Column<int>(type: "INTEGER", nullable: true),
                    UploadedBytes = table.Column<long>(type: "INTEGER", nullable: false),
                    CreatedAt = table.Column<DateTime>(type: "TEXT", nullable: false),
                    UpdatedAt = table.Column<DateTime>(type: "TEXT", nullable: false),
                    CompletedAt = table.Column<DateTime>(type: "TEXT", nullable: true),
                    LastProgressAt = table.Column<DateTime>(type: "TEXT", nullable: true),
                    LastError = table.Column<string>(type: "TEXT", nullable: true)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_UploadJobs", x => x.Id);
                    table.ForeignKey(
                        name: "FK_UploadJobs_DeviceFiles_DeviceId_DeviceFileId",
                        columns: x => new { x.DeviceId, x.DeviceFileId },
                        principalTable: "DeviceFiles",
                        principalColumns: new[] { "DeviceId", "Id" },
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateIndex(
                name: "IX_UploadJobs_ActivePerFile",
                table: "UploadJobs",
                columns: new[] { "DeviceId", "DeviceFileId" },
                unique: true,
                filter: "\"Status\" IN ('queued', 'uploading')");

            migrationBuilder.CreateIndex(
                name: "IX_UploadJobs_Status",
                table: "UploadJobs",
                column: "Status");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "UploadJobs");

            migrationBuilder.DropTable(
                name: "DeviceFiles");

            migrationBuilder.DropTable(
                name: "Devices");
        }
    }
}
