using FileSync.Api.Common;
using Microsoft.EntityFrameworkCore;

namespace FileSync.Api.Data;

public class AppDbContext(DbContextOptions<AppDbContext> options) : DbContext(options)
{
    public DbSet<Device> Devices => Set<Device>();
    public DbSet<DeviceFile> DeviceFiles => Set<DeviceFile>();
    public DbSet<UploadJob> UploadJobs => Set<UploadJob>();
    public DbSet<CloudObject> CloudObjects => Set<CloudObject>();
    public DbSet<CloudUpload> CloudUploads => Set<CloudUpload>();

    protected override void OnModelCreating(ModelBuilder b)
    {
        b.Entity<Device>(e =>
        {
            e.HasKey(x => x.Id);
            e.Property(x => x.Id).HasMaxLength(Ids.MaxLength);
            e.HasMany(x => x.Files).WithOne(x => x.Device).HasForeignKey(x => x.DeviceId);
        });

        b.Entity<DeviceFile>(e =>
        {
            e.HasKey(x => new { x.DeviceId, x.Id });
            e.Property(x => x.Id).HasMaxLength(Ids.MaxLength);
        });

        b.Entity<UploadJob>(e =>
        {
            e.HasKey(x => x.Id);
            e.HasIndex(x => new { x.DeviceId, x.DeviceFileId });
            e.HasIndex(x => x.Status);
            // At most one active job per device file; makes job creation idempotent under concurrency.
            e.HasIndex(x => new { x.DeviceId, x.DeviceFileId })
                .IsUnique()
                .HasFilter($"\"Status\" IN ('{JobStatuses.Queued}', '{JobStatuses.Uploading}')")
                .HasDatabaseName("IX_UploadJobs_ActivePerFile");
            e.HasOne<DeviceFile>().WithMany().HasForeignKey(x => new { x.DeviceId, x.DeviceFileId });
        });

        b.Entity<CloudObject>(e =>
        {
            e.HasKey(x => x.Key);
            e.HasIndex(x => new { x.DeviceId, x.FileId });
        });
    }
}
