import * as React from "react";
import { ChevronLeft, ChevronRight, Search, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";

export interface MasterDetailLayoutProps<TItem> {
  items: TItem[];
  getItemKey: (item: TItem, globalIdx: number) => React.Key;
  renderItem: (item: TItem, globalIdx: number) => React.ReactNode;
  searchQuery?: string;
  onSearchQueryChange?: (q: string) => void;
  searchPlaceholder?: string;
  listHeaderLeft?: React.ReactNode;
  listHeaderRight?: React.ReactNode;
  emptyListMessage?: string;
  detailContent: React.ReactNode;
  enablePagination?: boolean;
  initialPageSize?: number;
  pageSizeOptions?: number[];
  listClassName?: string;
  detailClassName?: string;
}

export function MasterDetailLayout<TItem>({
  items,
  getItemKey,
  renderItem,
  searchQuery,
  onSearchQueryChange,
  searchPlaceholder = "Cari item...",
  listHeaderLeft,
  listHeaderRight,
  emptyListMessage = "Tidak ada item yang cocok dengan filter aktif.",
  detailContent,
  enablePagination = true,
  initialPageSize = 15,
  pageSizeOptions = [10, 15, 25, 50],
  listClassName,
  detailClassName,
}: MasterDetailLayoutProps<TItem>) {
  const [page, setPage] = React.useState(1);
  const [pageSize, setPageSize] = React.useState(initialPageSize);

  const totalPages = enablePagination
    ? Math.max(1, Math.ceil(items.length / pageSize))
    : 1;
  const safePage = Math.min(page, totalPages);

  React.useEffect(() => {
    setPage(1);
  }, [searchQuery, pageSize]);

  const visibleItems = enablePagination
    ? items.slice((safePage - 1) * pageSize, safePage * pageSize)
    : items;

  const baseIndex = enablePagination ? (safePage - 1) * pageSize : 0;

  return (
    <div className="grid grid-cols-12 gap-5 min-h-[520px]">
      {/* Panel Kiri (Col 4): Master List */}
      <Card
        className={cn(
          "col-span-4 rounded-2xl p-3.5 space-y-3 flex flex-col max-h-[620px]",
          listClassName
        )}
      >
        {onSearchQueryChange !== undefined && (
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <Input
              placeholder={searchPlaceholder}
              value={searchQuery ?? ""}
              onChange={(e) => onSearchQueryChange(e.target.value)}
              className="pl-8 pr-7 font-mono"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => onSearchQueryChange("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded text-muted-foreground hover:text-foreground transition-colors"
                title="Hapus pencarian"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        )}

        {(listHeaderLeft || listHeaderRight) && (
          <div className="text-[10px] font-mono uppercase text-muted-foreground px-1 flex items-center justify-between">
            <div>{listHeaderLeft}</div>
            <div>{listHeaderRight}</div>
          </div>
        )}

        <div className="flex-1 overflow-y-auto space-y-2 pr-1">
          {visibleItems.length > 0 ? (
            visibleItems.map((item, idx) => {
              const globalIdx = baseIndex + idx;
              return (
                <React.Fragment key={getItemKey(item, globalIdx)}>
                  {renderItem(item, globalIdx)}
                </React.Fragment>
              );
            })
          ) : (
            <div className="p-8 text-center text-xs text-muted-foreground font-mono">
              {emptyListMessage}
            </div>
          )}
        </div>

        {enablePagination && items.length > 0 && (
          <div className="pt-2.5 border-t border-border flex items-center justify-between gap-2 text-[10px] font-mono text-muted-foreground">
            <select
              value={pageSize}
              onChange={(e) => setPageSize(Number(e.target.value))}
              className="px-2 py-0.5 rounded-lg border border-input bg-card text-foreground text-[10px] font-semibold focus:outline-none cursor-pointer"
              title="Jumlah item per halaman"
            >
              {pageSizeOptions.map((size) => (
                <option key={size} value={size}>
                  {size} / hal
                </option>
              ))}
            </select>
            <span>
              Hal <b className="text-foreground">{safePage}</b>/{totalPages}
            </span>
            <div className="flex items-center gap-1">
              <Button
                variant="outline"
                size="icon-xs"
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={safePage <= 1}
                title="Halaman sebelumnya"
              >
                <ChevronLeft className="w-3 h-3" />
              </Button>
              <Button
                variant="outline"
                size="icon-xs"
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                disabled={safePage >= totalPages}
                title="Halaman berikutnya"
              >
                <ChevronRight className="w-3 h-3" />
              </Button>
            </div>
          </div>
        )}
      </Card>

      {/* Panel Kanan (Col 8): Detail Content */}
      <Card
        className={cn(
          "col-span-8 rounded-2xl p-5 flex flex-col justify-between",
          detailClassName
        )}
      >
        {detailContent}
      </Card>
    </div>
  );
}
